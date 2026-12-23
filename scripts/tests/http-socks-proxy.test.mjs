import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { startHttpSocksProxy } from '../../src/infrastructure/http-socks-proxy.ts';
import { ffmpegArgs, newest, select } from '../live-source.mjs';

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
    protocol: 'https',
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

test('FFmpeg fetches both HLS inputs and segments via SOCKS, fails closed on disconnect', async (t) => {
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
  let online = true;
  const port = await listen(t, (socket) => {
    socket.once('data', () => {
      if (!online) return socket.destroy();
      socket.write(Buffer.from([5, 0]));
      socket.once('data', () => {
        socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        socket.once('data', (data) => {
          const path = data.toString().split(' ')[1];
          paths.push(path);
          const body =
            media[path] ??
            Buffer.from(
              `#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n${path[1]}.ts\n#EXT-X-ENDLIST\n`,
            );
          socket.write(
            `HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n`,
          );
          socket.end(body);
        });
      });
    });
  });
  const proxy = await startHttpSocksProxy(`socks5://127.0.0.1:${port}`);
  t.after(proxy.close);
  const inputs = ['v', 'a'].map((name) => ({ url: `http://127.0.0.1:${origin}/${name}.m3u8` }));
  const args = ffmpegArgs(inputs, proxy.url);
  const run = () =>
    promisify(execFile)('ffmpeg', args, {
      env: { PATH: process.env.PATH, http_proxy: proxy.url, https_proxy: proxy.url },
      encoding: 'buffer',
      timeout: 10000,
    });
  const { stdout } = await run();
  for (const box of ['moov', 'moof', 'mdat', 'avc1', 'mp4a']) assert(stdout.includes(box));
  assert.deepEqual(paths.sort(), ['/a.m3u8', '/a.ts', '/v.m3u8', '/v.ts']);
  online = false;
  await assert.rejects(run(), (error) => error.code > 0 && !error.killed);
  assert.equal(direct, 0);
});
