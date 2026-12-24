// Local Linux stand: transient user units, private nginx, synthetic FFmpeg input.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { createHttpHarness } from './tests/http-test-helpers.mjs';

const h = await createHttpHarness('live-stand', {
  // Include the idle minute and the longer recovery scenario.
  SESSION_MAX_AGE: '600000',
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
const viewers = Array.from({ length: 4 }, () => h.sessionCookie(h.seedUser()));
const channels = ['first', 'second', 'third'].map((name) => h.seedChannel({ name }).id);
const bin = `${dir}/bin`;
const hls = process.argv.includes('--hls');
let nginx;
let started = false;
try {
  if (hls && process.argv.includes('--480p')) writeFileSync(`${dir}/480p`, '');
  writeFileSync(
    `${bin}/yt-dlp`,
    `#!/bin/sh
if [ -f "${dir}/proxy-down" ]; then echo ProxyError >&2; exit 1; fi
if [ -f "${dir}/ended" ]; then echo '{"id":"livevideo01","live_status":"post_live"}'; exit; fi
if [ -f "${dir}/expired" ]; then
  rm "${dir}/expired"
  echo '{"id":"livevideo01","live_status":"is_live","formats":[{"protocol":"m3u8","url":"https://private.invalid/live?expire=1","height":360,"vcodec":"avc1.4","acodec":"mp4a.40.2"}]}'
  exit
fi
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
size=640x360
if [ -f "${dir}/480p" ]; then size=854x480; fi
exec /usr/bin/ffmpeg -v error -re -f lavfi -i testsrc2=s=$size:r=25 -f lavfi -i sine=r=48000 \
  -c:v libx264 -preset ultrafast ${hls ? '-b:v 800k -g 125' : '-g 25'} -c:a aac -video_track_timescale 90000 \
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
    location ~ ^/(engine/core\\.js|parts/[a-z-]+/(index|handlers|template)\\.js|static/js/media-queue\\.js|static/css/style\\.css)$ {
      root "${process.cwd()}/src";
      types { text/javascript js; text/css css; }
    }
    location / {
      proxy_set_header Host $http_host;
      proxy_pass ${h.origin};
    }
    ${readFileSync('scripts/setup/vidium-live.conf', 'utf8').replace('/run/vidium-live/control.data', `${socket}.data`)}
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
      signal: AbortSignal.timeout(hls ? 60000 : 30000),
    });
  const select = (viewer, channelId) => call('/api/live/switch', viewer, { channelId });
  const stream = (gen, viewer) => call(`/live/stream?generation=${gen}`, viewer);
  async function waitFor(check, seconds = 10) {
    for (let i = 0; i < seconds * 10; i++) {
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
  const index = '/live/hls/index.m3u8?generation=1';
  async function playlist() {
    const res = await call(index, 1);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    if (res.status === 503) {
      assert.equal(res.headers.get('retry-after'), '3');
      return;
    }
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'application/vnd.apple.mpegurl');
    const text = await res.text();
    assert.equal(Number(res.headers.get('content-length')), text.length);
    const urls = [
      ...text.matchAll(/(?:URI="|^)((?:init\.mp4|segment\.m4s)\?generation=1(?:&seq=\d+)?)/gm),
    ].map((m) => `/live/hls/${m[1]}`);
    assert.ok(urls.length >= 7);
    return urls;
  }
  if (hls) {
    assert.equal((await call('/protected_live/hls/1/index')).status, 404);
    assert.equal(await playlist(), undefined);
    let urls;
    await waitFor(async () => (urls = await playlist()), 35);
    const verify = async (url) => {
      assert.equal((await call(url, -1)).status, 401);
      const res = await call(url, 1);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'video/mp4');
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const bytes = Buffer.from(await res.arrayBuffer());
      assert.equal(bytes.length, Number(res.headers.get('content-length')));
      assert.equal(bytes.toString('ascii', 4, 8), url.includes('init') ? 'ftyp' : 'moof');
      return bytes;
    };
    const objects = await Promise.all(urls.map(verify));
    const input = Buffer.concat(objects);
    const packets = JSON.parse(
      execFileSync(
        '/usr/bin/ffprobe',
        [
          '-v',
          'error',
          '-show_entries',
          'packet=stream_index,dts,duration,flags',
          '-of',
          'json',
          'pipe:0',
        ],
        { input, encoding: 'utf8' },
      ),
    ).packets;
    for (const index of [0, 1]) {
      const track = packets.filter((packet) => packet.stream_index === index);
      assert.ok(track.length);
      if (!index) assert.ok(track[0].flags.includes('K'));
      for (let i = 1; i < track.length; i++)
        assert.equal(track[i].dts, track[i - 1].dts + track[i - 1].duration);
    }
    console.log(
      `continuous video and audio, ${input.length} bytes in ${urls.length - 1} segments plus init`,
    );
    execFileSync(
      '/usr/bin/ffmpeg',
      ['-v', 'error', '-xerror', '-i', 'pipe:0', '-map', '0:v', '-map', '0:a', '-f', 'null', '-'],
      { input },
    );
    await delay(5100);
    assert.notEqual((await playlist())[1], urls[1]);
    await verify(urls[1]);
    assert.ok((await first.read()).value.length);
    assert.equal(readFileSync(`${dir}/children`, 'utf8').trim().split('\n').length, 1);
    console.log('simultaneous MP4 and HLS, previous playlist still readable');
    h.db.prepare('UPDATE channel_live_status SET checked_at=?').run(Date.now());
  }
  await (await watch(1, 1)).cancel();
  assert.deepEqual(await (await select(2, channels[1])).json(), { ok: true, generation: 2 });
  await closed(first);
  assert.equal((await stream(1)).status, 409);
  assert.equal((await call(index)).status, 409);
  const second = await watch(2, 1);
  h.db
    .prepare("UPDATE sessions SET expires='2000-01-01T00:00:00Z' WHERE sid=?")
    .run(viewers[1].sid);
  const start = Date.now();
  await closed(second);
  assert.equal((await call('/live/hls/init.mp4?generation=2', 1)).status, 401);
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
  assert.equal((await call('/live/hls/index.m3u8?generation=2')).status, 503);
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
  assert.deepEqual(await (await select(3, channels[0])).json(), { ok: true, generation: 3 });
  assert.ok(pid() && pid() !== owner);
  await (await watch(3, 0)).cancel();
  assert.equal(journal().match(/live service ready/g)?.length, 2);
  console.log('second activation only after a new selection');
  const recovery = process.argv.includes('--recovery');
  if (process.argv.includes('--player') || recovery) {
    const { chromium } = await import('playwright-core');
    const browser = await chromium.launch({
      executablePath: process.env.VIDIUM_CHROMIUM_PATH || '/usr/bin/google-chrome',
    });
    try {
      const open = async (viewer) => {
        const page = await browser.newPage();
        await page.context().addCookies([{ name: 'sid', value: viewers[viewer].sid, url: origin }]);
        await page.goto(`${origin}/live`, { waitUntil: 'domcontentloaded' });
        return page;
      };
      const [a, b] = await Promise.all([open(0), open(2)]);
      const playing = (page, gen) =>
        page.waitForFunction(
          ({ generation, height }) => {
            const video = document.querySelector('video');
            return (
              video?.src.endsWith(`generation=${generation}`) &&
              video.videoHeight === height &&
              document.querySelector('[data-ref="quality"]').textContent === `${height}p` &&
              video.currentTime > 0 &&
              !video.paused
            );
          },
          { generation: gen, height: gen === 5 && !recovery ? 480 : 360 },
        );
      const switchTo = async (index) => {
        h.db.prepare('UPDATE channel_live_status SET checked_at=?').run(Date.now());
        await a.locator(`[data-id="${channels[index]}"]`).click();
      };
      const toggle = (page) => page.locator('[data-action="toggle"]').click();
      await Promise.all([toggle(a), toggle(b)]);
      await Promise.all([playing(a, 3), playing(b, 3)]);
      console.log('two viewers decoding A');
      if (recovery) {
        const child = () =>
          Number(readFileSync(`${dir}/children`, 'utf8').trim().split('\n').at(-1));
        const status = async () => (await call('/api/live/status')).json();
        let since;
        async function fault(name, signal) {
          since = Date.now();
          const old = child();
          const target = signal === 'worker' ? pid() : old;
          assert.ok(Number.isSafeInteger(target) && target > 1);
          if (name) writeFileSync(`${dir}/${name}`, '');
          process.kill(target, signal === 'worker' ? 'SIGKILL' : signal);
          await waitFor(() => {
            try {
              process.kill(-old, 0);
              return false;
            } catch (err) {
              return err.code === 'ESRCH';
            }
          }, 30);
          console.log(`${name || signal}: old group gone after ${Date.now() - since}ms`);
        }
        async function expect(generation, state, seconds) {
          await waitFor(async () => {
            const row = await status();
            return row.status === state && row.generation === generation;
          }, seconds);
          console.log(`${generation} ${state} +${Date.now() - since}ms`);
        }
        await fault('expired', 'SIGKILL');
        await expect(4, 'reconnecting');
        await expect(5, 'reconnecting');
        await Promise.all([playing(a, 5), playing(b, 5)]);
        await expect(5, 'live');
        await toggle(b);
        await fault(null, 'SIGSTOP');
        await expect(6, 'reconnecting');
        await playing(a, 6);
        await expect(6, 'live');
        assert.equal(await b.locator('video').getAttribute('src'), null);
        await fault('ended', 'SIGKILL');
        await expect(7, 'reconnecting');
        await expect(7, 'ended', 30);
        await a.getByText('Broadcast ended').waitFor();
        assert.equal(
          h.db.prepare('SELECT status FROM channel_live_status WHERE channel_id=?').get(channels[0])
            .status,
          'offline',
        );
        unlinkSync(`${dir}/ended`);
        const restart = async (gen) => {
          await waitFor(() => !pid());
          h.db.prepare('UPDATE channel_live_status SET checked_at=?').run(Date.now());
          assert.equal((await select(0, channels[1])).status, 200);
          await (await watch(gen, 0)).cancel();
        };
        await restart(8);
        await fault(null, 'worker');
        await expect(8, 'error');
        await passive(8);
        await delay(15000);
        await restart(9);
        await fault('proxy-down', 'SIGKILL');
        for (const gen of [10, 11, 12, 13]) await expect(gen, 'reconnecting', 20);
        await expect(13, 'error', 30);
        await waitFor(() => !pid());
        console.log(`service stopped +${Date.now() - since}ms`);
      } else {
        await delay(15000);
        await switchTo(1);
        await Promise.all([playing(a, 4), playing(b, 4)]);
        await toggle(b);
        console.log('both followed B; second stopped');
        await delay(15000);
        // Keep the advertised height at 360p to verify correction from decoded metadata.
        writeFileSync(`${dir}/480p`, '');
        await switchTo(2);
        await playing(a, 5);
        await b
          .locator('[data-ref="program"]')
          .filter({ hasText: /^third$/ })
          .waitFor();
        assert.equal(await b.locator('video').getAttribute('src'), null);
        await toggle(b);
        await playing(b, 5);
        assert.equal((await (await call('/api/live/status')).json()).generation, 5);
        await Promise.all([toggle(a), b.locator('video').evaluate((video) => video.pause())]);
        await b.getByText('Stopped on this device').waitFor();
        assert.equal(await b.locator('video').getAttribute('src'), null);
        console.log('second rejoined C; checking idle expiry after Stop and native pause');
        const activity = () =>
          h.db.prepare('SELECT page_active_at, player_active_at FROM live_state').get();
        const last = activity().player_active_at;
        assert.ok(last);
        await delay(55000);
        assert.equal(activity().player_active_at, last);
        await delay(7000);
        assert.equal(activity().player_active_at, null);
        assert.ok(activity().page_active_at > last + 45000);
        assert.equal((await (await call('/api/live/status')).json()).status, 'idle');
        assert.equal(pid(), 0);
        await Promise.all([a, b].map((page) => page.getByText('Choose a channel').waitFor()));
        console.log('catalog activity did not keep the service alive');
      }
    } finally {
      await browser.close();
    }
  }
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
