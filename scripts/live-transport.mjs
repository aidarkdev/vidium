// Local Linux stand: transient user units, private nginx, synthetic FFmpeg input.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { createHttpHarness } from './tests/http-test-helpers.mjs';

const h = await createHttpHarness('live-stand', {
  YTDLP_PROXY: 'socks5h://127.0.0.1:1',
  PROXY_STATUS_PATH: '/unused',
});
const dir = h.temporaryDirectory;
const socket = `${dir}/control`;
process.env.LIVE_SOCKET = socket;
const unit = `vidium-stand-${process.pid}`;
const run = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8' });
const systemctl = (...args) => run('systemctl', '--user', ...args);
const service = `${unit}.service`;
const listener = `${unit}.socket`;
const pid = () => Number(systemctl('show', '-p', 'MainPID', '--value', service));
const journal = () => run('journalctl', '--user', '-u', service, '--no-pager', '-o', 'cat');
const mode = (path) => statSync(path).mode & 0o777;
const viewers = Array.from({ length: 3 }, () => h.sessionCookie(h.seedUser()));
const channels = ['first', 'second'].map((name) => h.seedChannel({ name }).id);
const bin = `${dir}/bin`;
let nginx;
let started = false;
try {
  writeFileSync(
    `${bin}/yt-dlp`,
    `#!/bin/sh
case "$*" in
  *--flat-playlist*) echo '{"entries":[{"id":"livevideo01","live_status":"is_live"}]}' ;;
  *--dump-json*) echo '{"id":"livevideo01","live_status":"is_live","title":"News","formats":[{"protocol":"m3u8","url":"https://private.invalid/live","height":360,"vcodec":"avc1.4","acodec":"mp4a.40.2"}]}' ;;
  *) exit 1 ;;
esac
`,
  );
  writeFileSync(
    `${bin}/ffmpeg`,
    `#!/bin/sh
echo $$ >> "${dir}/children"
exec /usr/bin/ffmpeg -v error -re -f lavfi -i testsrc2=s=640x360:r=25 -f lavfi -i sine=r=48000 \
  -c:v libx264 -preset ultrafast -g 25 -c:a aac -video_track_timescale 90000 \
  -movflags +delay_moov+frag_keyframe+default_base_moof+skip_trailer -f mp4 pipe:1
`,
    { mode: 0o700 },
  );
  const keys =
    'PORT HOST DB_PATH MEDIA_DIR DISK_HIGH_WATERMARK DISK_LOW_WATERMARK YTDLP_PROXY PROXY_STATUS_PATH YTDLP_COOKIES CRAWL_INITIAL INVITE_CODE SESSION_MAX_AGE DEFAULT_LANG LIVE_SOCKET'.split(
      ' ',
    );
  writeFileSync(`${dir}/env`, keys.map((key) => `${key}="${process.env[key]}"`).join('\n'));
  run(
    'systemd-run',
    '--user',
    `--unit=${unit}`,
    `--socket-property=ListenStream=${socket}`,
    '--socket-property=SocketMode=0600',
    '--socket-property=RemoveOnStop=yes',
    '--property=KillMode=mixed',
    '--property=TimeoutStopSec=10s',
    '--property=UMask=0077',
    `--setenv=PATH=${bin}:/usr/bin:/bin`,
    process.execPath,
    `--env-file=${dir}/env`,
    `${process.cwd()}/src/live-service.ts`,
  );
  started = true;
  assert.equal(mode(socket), 0o600);
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  probe.close();
  const origin = `http://127.0.0.1:${port}`;
  writeFileSync(
    `${dir}/nginx.conf`,
    `
daemon off;
pid nginx.pid;
error_log error.log;
events {}
http {
  access_log off;
  client_body_temp_path body;
  proxy_temp_path proxy;
  fastcgi_temp_path fastcgi;
  scgi_temp_path scgi;
  uwsgi_temp_path uwsgi;
  server {
    listen 127.0.0.1:${port};
    location / {
      proxy_set_header Host $http_host;
      proxy_pass ${h.origin};
    }
    location /protected_live/ {
      internal;
      proxy_pass http://unix:${socket}.data:;
      proxy_http_version 1.1;
      proxy_pass_request_headers off;
      proxy_set_header Cookie $http_cookie;
      proxy_hide_header Cache-Control;
      proxy_cache off;
      proxy_buffering off;
      proxy_max_temp_file_size 0;
      proxy_ignore_client_abort off;
      max_ranges 0;
    }
  }
}`,
  );
  const args = ['-p', `${dir}/`, '-c', 'nginx.conf', '-e', 'stderr'];
  run('nginx', ...args, '-t');
  nginx = spawn('nginx', args, { stdio: 'inherit' });
  const call = (path, viewer = 0, body) =>
    fetch(origin + path, {
      headers: { Origin: origin, Cookie: viewers[viewer]?.header ?? '' },
      method: body ? 'POST' : 'GET',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
  const select = (viewer, channelId) => call('/api/live/switch', viewer, { channelId });
  const stream = (gen, viewer) => call(`/live/stream?generation=${gen}`, viewer);
  async function waitFor(check) {
    for (let i = 0; i < 100; i++) {
      if (await check()) return;
      await delay(100);
    }
    throw new Error('stand timed out');
  }
  await waitFor(() =>
    call('/api/live/status').then(
      (r) => r.ok,
      () => false,
    ),
  );
  async function passive(gen) {
    assert.equal((await call('/api/live/channels')).status, 200);
    assert.equal((await call('/api/live/status')).status, 200);
    assert.equal(
      (await call('/api/live/heartbeat', 0, { page: true, playing: false })).status,
      200,
    );
    assert.equal(
      (await call('/api/live/heartbeat', 0, { page: false, playing: true, generation: gen }))
        .status,
      409,
    );
    assert.equal((await stream(gen)).status, 409);
    assert.equal(pid(), 0);
  }
  await passive(1);
  assert.equal((await select(0, channels[0])).status, 409);
  assert.equal(pid(), 0);
  h.db.exec('UPDATE channels SET live_enabled=1 WHERE id>1');
  for (const id of channels)
    h.db
      .prepare(`INSERT INTO channel_live_status
    (channel_id,status,checked_at,check_started_at) VALUES (?,'live',?,1)`)
      .run(id, Date.now());
  const replies = await Promise.all(
    [0, 1].map((i) => select(i, channels[0]).then((r) => r.json())),
  );
  assert.deepEqual(replies, [
    { ok: true, generation: 1 },
    { ok: true, generation: 1 },
  ]);
  const owner = pid();
  assert.ok(owner);
  assert.equal(mode(`${socket}.data`), 0o660);
  async function watch(gen, viewer) {
    await waitFor(async () => (await (await call('/api/live/status')).json()).status === 'live');
    assert.equal((await stream(gen, -1)).status, 401);
    assert.equal((await call(`/protected_live/${gen}`)).status, 404);
    const res = await stream(gen, viewer);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'video/mp4');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('x-accel-redirect'), null);
    const reader = res.body.getReader();
    let bytes = Buffer.alloc(0);
    let end = Infinity;
    while (bytes.length < end) {
      const { value, done } = await reader.read();
      assert.ok(!done && bytes.length < 1024 * 1024);
      bytes = Buffer.concat([bytes, value]);
      const offset = bytes.indexOf('mdat') - 4;
      if (offset > 0) end = offset + bytes.readUInt32BE(offset);
    }
    assert.equal(bytes.toString('ascii', 4, 8), 'ftyp');
    assert.ok(bytes.includes('moof'));
    console.log(`generation ${gen}: received init and fragment`);
    return reader;
  }
  async function closed(reader) {
    try {
      while (!(await reader.read()).done) {}
    } catch (err) {
      assert.equal(err.name, 'TypeError');
    }
  }
  const first = await watch(1, 0);
  await (await watch(1, 1)).cancel();
  assert.deepEqual(await (await select(2, channels[1])).json(), { ok: true, generation: 2 });
  await closed(first);
  assert.equal((await stream(1)).status, 409);
  const second = await watch(2, 1);
  h.db
    .prepare("UPDATE sessions SET expires='2000-01-01T00:00:00Z' WHERE sid=?")
    .run(viewers[1].sid);
  const start = Date.now();
  await closed(second);
  console.log(`expired viewer disconnected in ${Date.now() - start} ms`);
  assert.ok(Date.now() - start <= 15000);
  assert.equal(pid(), owner);
  systemctl('stop', service);
  await passive(2);
  // Even a still-fresh SQLite row after abrupt death only reaches the data socket.
  h.db
    .prepare("UPDATE live_state SET status='live', channel_id=?, worker_fresh_until=?")
    .run(channels[1], Date.now() + 5000);
  assert.equal((await stream(2)).status, 502);
  assert.equal(pid(), 0);
  const children = readFileSync(`${dir}/children`, 'utf8').trim().split('\n');
  assert.equal(children.length, 2);
  for (const child of children)
    assert.throws(() => process.kill(-Number(child), 0), { code: 'ESRCH' });
  assert.deepEqual(readdirSync(`${dir}/proxy`), []);
  const logs = journal();
  assert.equal(logs.match(/live service ready/g)?.length, 1);
  const output = logs + readFileSync(`${dir}/error.log`, 'utf8');
  for (const secret of ['private.invalid', process.env.YTDLP_PROXY, ...viewers.map((v) => v.sid)])
    assert.ok(!output.includes(secret));
  console.log('one activation, no remaining child groups or proxy files');
  assert.deepEqual(await (await select(0, channels[0])).json(), { ok: true, generation: 3 });
  assert.ok(pid() && pid() !== owner);
  await (await watch(3, 0)).cancel();
  assert.equal(journal().match(/live service ready/g)?.length, 2);
  console.log('second activation only after a new selection');
} finally {
  if (nginx && nginx.exitCode === null) {
    const exit = once(nginx, 'exit');
    nginx.kill();
    await exit;
  }
  try {
    if (started) systemctl('stop', listener, ...(pid() ? [service] : []));
  } finally {
    await h.close();
  }
}
