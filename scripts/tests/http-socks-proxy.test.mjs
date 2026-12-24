import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as httpsServer } from 'node:https';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startHttpSocksProxy } from '../../src/infrastructure/http-socks-proxy.ts';
import { LiveBuffer } from '../../src/infrastructure/live-buffer.ts';
import { startHlsGateway } from '../../src/infrastructure/live-hls.js';
import { newest, remux, select } from '../live-source.mjs';

async function listen(t, handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return server.address().port;
}

async function send(proxy, message) {
  const client = connect(Number(new URL(proxy.url).port), '127.0.0.1');
  client.setTimeout(3000, () => client.destroy(new Error('timeout')));
  client.write(message);
  let reply = '';
  for await (const chunk of client) reply += chunk;
  return reply;
}

test('CONNECT uses remote DNS, handles fragmented auth and forwards early bytes', async (t) => {
  const port = await listen(t, (socket) => {
    socket.once('data', (hello) => {
      assert.deepEqual([...hello], [5, 1, 2]);
      socket.write(Buffer.from([5]));
      setImmediate(() => socket.write(Buffer.from([2])));
      socket.once('data', (auth) => {
        assert.deepEqual([...auth], [1, 1, 97, 1, 64]);
        socket.write(Buffer.from([1, 0]));
        socket.once('data', (request) => {
          assert.deepEqual([...request.subarray(0, 5)], [5, 1, 0, 3, 12]);
          assert.equal(request.subarray(5, -2).toString(), 'test.invalid');
          assert.equal(request.readUInt16BE(request.length - 2), 443);
          socket.write(Buffer.from([5, 0, 0, 3, 1, 97, 0, 0, 65]));
          socket.once('data', (chunk) => socket.end(chunk));
        });
      });
    });
  });
  const proxy = await startHttpSocksProxy(`socks5h://a:%40@127.0.0.1:${port}`);
  t.after(proxy.close);
  assert.match(proxy.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const reply = await send(
    proxy,
    'CONNECT test.invalid:443 HTTP/1.1\r\nHost: test.invalid\r\n\r\nB',
  );
  assert.match(reply, /^HTTP\/1.1 200 .*\r\n\r\nAB$/);
});

test('GET forwards path and range through SOCKS without proxy credentials', async (t) => {
  const port = await listen(t, (socket) => {
    socket.once('data', (hello) => {
      assert.deepEqual([...hello], [5, 1, 0]);
      socket.write(Buffer.from([5, 0]));
      socket.once('data', () => {
        socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        socket.once('data', (data) => {
          assert.match(data.toString(), /^GET \/a\?b=c HTTP/);
          assert.match(data.toString(), /range: bytes=0-/i);
          assert.doesNotMatch(data.toString(), /secret/);
          socket.end('HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\nabc');
        });
      });
    });
  });
  const proxy = await startHttpSocksProxy(`socks5://127.0.0.1:${port}`);
  t.after(proxy.close);
  const reply = await send(
    proxy,
    'GET http://test.invalid/a?b=c HTTP/1.1\r\nHost: test.invalid\r\nRange: bytes=0-\r\nProxy-Authorization: secret\r\n\r\n',
  );
  assert.match(reply, /\r\n\r\nabc$/);
});

test('failed SOCKS negotiation never falls back to a reachable destination', async (t) => {
  await assert.rejects(startHttpSocksProxy('http://secret@localhost'), /Invalid SOCKS5/);
  let direct = 0;
  const origin = await listen(t, (socket) => {
    direct++;
    socket.destroy();
  });
  const port = await listen(t, (socket) =>
    socket.once('data', () => socket.end(Buffer.from([5, 255]))),
  );
  const proxy = await startHttpSocksProxy(`socks5://127.0.0.1:${port}`);
  t.after(proxy.close);
  for (const start of [`GET http://127.0.0.1:${origin}/`, `CONNECT 127.0.0.1:${origin}`]) {
    assert.match(
      await send(proxy, `${start} HTTP/1.1\r\nHost: localhost\r\n\r\n`),
      /^HTTP\/1.1 502/,
    );
  }
  assert.equal(direct, 0);
});

test('only newest active stream, compatible inputs and height fallback', () => {
  const base = {
    protocol: 'm3u8_native',
    url: 'https://test.invalid/',
    vcodec: 'avc1.42',
    acodec: 'mp4a.40.2',
  };
  const formats = [240, 480, 720].map((height) => ({ ...base, height }));
  const old = { live_status: 'is_live', release_timestamp: 1, formats };
  const latest = {
    ...old,
    release_timestamp: 2,
    formats: [{ ...base, height: 360, vcodec: 'vp9' }],
  };
  const other = ['was_live', 'is_upcoming', 'not_live'].map((live_status) => ({ live_status }));
  assert.throws(() => newest(other), /no_live/);
  assert.throws(() => select(newest([old, ...other, latest]).formats, 360), /no_compatible_format/);
  assert.deepEqual(select(formats, 360), [formats[0]]);
  assert.deepEqual(select(formats, 480), [formats[1]]);
  const separate = [
    { ...base, height: 360, acodec: 'none' },
    { ...base, vcodec: 'none' },
  ];
  assert.deepEqual(select(separate, 360, true), separate);
});

function certificate(t) {
  const dir = mkdtempSync(join(tmpdir(), 'vidium-tls-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync(
    'openssl',
    [
      'req',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-x509',
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      'key',
      '-out',
      'cert',
    ],
    { cwd: dir, stdio: 'ignore' },
  );
  return { key: readFileSync(join(dir, 'key')), cert: readFileSync(join(dir, 'cert')) };
}

test('HTTPS HLS over SOCKS', { timeout: 30000 }, async (t) => {
  const segment = (source, codec) =>
    execFileSync('ffmpeg', [
      '-nostdin',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      source,
      '-t',
      '2',
      '-c',
      codec,
      '-f',
      'mpegts',
      'pipe:1',
    ]);
  const media = {
    '/v.ts': segment('testsrc2=size=160x90:rate=25', 'libx264'),
    '/a.ts': segment('sine=frequency=440', 'aac'),
  };
  const paths = [];
  let direct = 0;
  const origin = await listen(t, (socket) => {
    direct++;
    socket.destroy();
  });
  const trusted = certificate(t);
  const untrusted = certificate(t);
  let mode;
  let tunnels = 0;
  const serve = (req, res) => {
    paths.push(req.url);
    assert.equal(req.headers.range, 'bytes=0-');
    assert.equal(req.headers['user-agent'], 'test-agent');
    if (mode === 'recover' && paths.length === 1) return res.writeHead(503).end();
    if (mode === 'limited') return res.writeHead(429, { 'Retry-After': '30' }).end();
    if (req.url === '/drop.ts' || (mode === 'recover' && paths.length === 3)) {
      res.writeHead(200, { 'Content-Length': 10000 });
      return res.write(media['/v.ts'].subarray(0, 512), () => res.socket.destroy());
    }
    if (mode === 'refused' && req.url === '/v.ts') return res.writeHead(403).end();
    if (media[req.url]) return res.end(media[req.url]);
    const extra = mode === 'drop' ? '#EXTINF:2,\ndrop.ts\n' : '#EXT-X-ENDLIST\n';
    res.setHeader('Connection', mode === 'tls' ? 'close' : 'keep-alive');
    res.end(`#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n${req.url[1]}.ts\n${extra}`);
  };
  const good = httpsServer(trusted, serve);
  const bad = httpsServer(untrusted, serve);
  const port = await listen(t, (socket) => {
    socket.once('data', () => {
      if (mode === 'offline') return socket.destroy();
      socket.write(Buffer.from([5, 0]));
      socket.once('data', (request) => {
        assert.equal(request.readUInt16BE(request.length - 2), origin);
        tunnels++;
        socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        const server = mode === 'tls' && paths.length ? bad : good;
        server.emit('connection', socket);
      });
    });
  });
  const proxy = await startHttpSocksProxy(`socks5://127.0.0.1:${port}`);
  t.after(proxy.close);
  const run = async (scenario) => {
    mode = scenario;
    paths.length = tunnels = 0;
    const inputs = (['ok', 'recover'].includes(mode) ? ['v', 'a'] : ['v']).map((name) => ({
      url: `https://127.0.0.1:${origin}/${name}.m3u8`,
      http_headers: { 'User-Agent': 'test-agent' },
    }));
    const chunks = [];
    await remux(inputs, proxy.url, { ca: trusted.cert, onData: (chunk) => chunks.push(chunk) });
    return Buffer.concat(chunks);
  };
  await t.test('both trusted inputs and segments produce fMP4', async () => {
    const stdout = await run('ok');
    const buffer = new LiveBuffer();
    buffer.push(stdout);
    assert.equal(buffer.stats.fragments, 1);
    buffer.finish();
    assert.deepEqual(paths.sort(), ['/a.m3u8', '/a.ts', '/v.m3u8', '/v.ts']);
  });
  await t.test('rejects untrusted segment after a trusted playlist', async () => {
    await assert.rejects(run('tls'), /tls_failed/);
    assert.equal(tunnels, 2);
    assert.deepEqual(paths, ['/v.m3u8']);
  });
  await t.test('one FFmpeg survives a 503 playlist and a truncated segment', async () => {
    const buffer = new LiveBuffer();
    buffer.push(await run('recover'));
    assert.equal(buffer.stats.fragments, 1);
    assert.deepEqual(paths, ['/v.m3u8', '/v.m3u8', '/v.ts', '/v.ts', '/a.m3u8', '/a.ts']);
  });
  await t.test('a persistent dropped segment exhausts two local retries', async () => {
    await assert.rejects(run('drop'), /source_failed/);
    assert.deepEqual(paths, ['/v.m3u8', '/v.ts', '/drop.ts', '/drop.ts', '/drop.ts']);
    assert.equal(tunnels, 3);
  });
  await t.test('rate limits propagate to the worker without local retries', async () => {
    const now = Date.now();
    await assert.rejects(
      run('limited'),
      (err) => err.message === 'source_refused' && err.until >= now + 30000,
    );
    assert.deepEqual(paths, ['/v.m3u8']);
  });
  await t.test('switching cancels local retries without reporting a source failure', async () => {
    mode = 'recover';
    paths.length = 0;
    const controller = new AbortController();
    const gateway = await startHlsGateway(
      [{ url: `https://127.0.0.1:${origin}/v.m3u8`, http_headers: { 'User-Agent': 'test-agent' } }],
      proxy.url,
      assert.fail,
      { ca: trusted.cert, signal: controller.signal },
    );
    try {
      const received = once(good, 'request');
      const disconnected = assert.rejects(fetch(gateway.urls[0]), /fetch failed/);
      await received;
      controller.abort();
      await disconnected;
      assert.deepEqual(paths, ['/v.m3u8']);
    } finally {
      gateway.close();
    }
  });
  await t.test('first refusal stops FFmpeg without retry', async () => {
    await assert.rejects(run('refused'), /source_refused/);
    assert.deepEqual(paths, ['/v.m3u8', '/v.ts']);
  });
  await t.test('unavailable SOCKS fails closed at startup', async () => {
    await assert.rejects(run('offline'), /source_failed/);
    assert.deepEqual(paths, []);
  });
  assert.equal(direct, 0);
});
