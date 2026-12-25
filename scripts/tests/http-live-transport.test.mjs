import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createHttpHarness } from './http-test-helpers.mjs';

const h = await createHttpHarness('transport');
const { db, readJson } = h;
const { liveServers } = await import('../../src/live-service.ts');
const { setChannelLiveEnabled } = await import('../../src/catalog/live.ts');
const path = join(h.temporaryDirectory, 'control');
process.env.LIVE_SOCKET = path;
const user = h.seedUser();
const cookie = h.sessionCookie(user).header;
const admin = h.sessionCookie(h.seedUser({ role: 'admin' })).header;
const { id } = h.seedChannel();
const post = (json, cookieOverride = cookie) => ({ method: 'POST', cookie: cookieOverride, json });
const select = (channelId = id, sid) => h.sameOrigin('/api/live/switch', post({ channelId }, sid));
const status = () => h.request('/api/live/status', { cookie });
const stream = (value) => h.request(`/live/stream?generation=${value}`, { cookie });
test.after(h.close);

test('a stalled HLS socket releases its segment within the session deadline', {
  timeout: 15000,
}, async (t) => {
  const socketPath = `${path}.data`;
  const viewer = h.sessionCookie(user);
  const { data } = liveServers({
    hls(generation, resource, seq) {
      assert.deepEqual([generation, resource, seq], [2, 'segment', 42]);
      return { status: 200, boxes: [Buffer.alloc(3 * 1024 * 1024)] };
    },
  });
  data.listen(socketPath);
  await once(data, 'listening');
  const socket = connect(socketPath);
  t.after(() => {
    socket.destroy();
    data.closeAllConnections();
    data.close();
  });
  const request = once(data, 'request');
  socket.write(
    `GET /protected_live/hls/2/segment/42 HTTP/1.1\r\nHost: localhost\r\nCookie: ${viewer.header}\r\n\r\n`,
  );
  const [, res] = await request;
  assert.equal(res.statusCode, 200);
  assert.ok(res.writableLength > 0 && res.writableLength < 4 * 1024 * 1024);
  const closed = once(res, 'close');
  h.sessions.destroySession(viewer.sid);
  await closed;
  // Node versions disagree on writableFinished after destroy(). Drain only
  // after the server closes and check the actual truncated HTTP response.
  const chunks = [];
  for await (const chunk of socket) chunks.push(chunk);
  const received = Buffer.concat(chunks);
  const end = received.indexOf('\r\n\r\n');
  assert.ok(end > 0);
  assert.match(received.toString('ascii', 0, end), /Content-Length: 3145728/i);
  const bodyBytes = received.length - end - 4;
  assert.ok(bodyBytes > 0 && bodyBytes < 3 * 1024 * 1024);
});

test('logout closes the stream within 15s even when SQLite blocks the session timer', async (t) => {
  const { data } = liveServers({
    join(generation, res) {
      if (generation !== 5) return 0;
      res.writeHead(200);
      res.write('init');
      return 1;
    },
  });
  data.listen(0, '127.0.0.1');
  await once(data, 'listening');
  t.after(() => {
    data.close();
    data.closeAllConnections();
  });
  const viewer = h.sessionCookie(user);
  const get = (generation, cookie = '') =>
    fetch(`http://127.0.0.1:${data.address().port}/protected_live/${generation}`, {
      headers: { cookie },
    });
  assert.equal((await get(5)).status, 403);
  for (const path of [
    'hls/5/index?extra',
    'hls/5/segment/0',
    'hls/05/init',
    'hls/5/segment/9007199254740992',
  ])
    assert.equal((await get(path, viewer.header)).status, 403);
  assert.equal((await get('hls/5/index')).status, 403);
  assert.equal((await get(4, viewer.header)).status, 409);
  const response = await get(5, viewer.header);
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'init');
  const start = performance.now();
  h.sessions.destroySession(viewer.sid);
  const closed = assert.rejects(reader.read(), /terminated/).then(() => performance.now() - start);
  // WAL readers do not block on a writer. Force the worker's synchronous
  // write path to wait across the first scheduled session check.
  const writer = new DatabaseSync(process.env.DB_PATH);
  try {
    writer.exec('BEGIN IMMEDIATE');
    await delay(4000);
    const blocked = performance.now();
    assert.throws(() => db.exec('BEGIN IMMEDIATE'), /database is locked/);
    assert.ok(performance.now() - blocked >= 4900);
    // A second write at ~10.5s would block a late (14s) session check.
    if (!(await Promise.race([closed, delay(1500, false, { ref: false })]))) {
      assert.throws(() => db.exec('BEGIN IMMEDIATE'), /database is locked/);
    }
  } finally {
    writer.close();
  }
  const elapsed = await closed;
  assert.ok(elapsed < 15000, `logout took ${elapsed}ms`);
  assert.equal((await get(5, viewer.header)).status, 403);
});

test('cached live selections reach control regardless of age; cooldown spans sessions and isolates users', async (t) => {
  const calls = [];
  const { control } = liveServers({
    select(channelId, deadline) {
      assert.ok(deadline > Date.now());
      calls.push(channelId);
      return calls.length === 1 ? 42 : null;
    },
  });
  control.listen(path);
  await once(control, 'listening');
  t.after(() => control.close());
  await readJson(await select(id, ''), 401);
  await readJson(await h.hostileOrigin('/api/live/switch', post({ channelId: id })), 403);
  for (const json of [
    null,
    {},
    { channelId: 1 },
    { channelId: String(id) },
    { channelId: 1.5 },
    { channelId: id, url: 'secret' },
  ]) {
    await readJson(await h.sameOrigin('/api/live/switch', post(json)), 400);
  }
  await readJson(await select(), 409);
  setChannelLiveEnabled(id, true);
  await readJson(await select(), 409);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const cache = db.prepare(`INSERT OR REPLACE INTO channel_live_status
    (channel_id,status,checked_at,check_started_at,youtube_id) VALUES (?,?,?,1,'private')`);
  for (const state of ['offline', 'checking', 'error']) {
    cache.run(id, state, now);
    await readJson(await select(), 409);
  }
  cache.run(id, 'live', now + 1);
  await readJson(await select(), 409);
  assert.deepEqual(calls, []);
  cache.run(id, 'live', now - 86400000);
  assert.deepEqual(await readJson(await select(), 200), { ok: true, generation: 42 });
  await readJson(await select(id, h.sessionCookie(user).header), 429);
  await readJson(await select(id, admin), 409);
  assert.deepEqual(calls, [id, id]);
  process.env.LIVE_SOCKET = `${path}-missing`;
  t.mock.method(Date, 'now', () => now + 15000);
  cache.run(id, 'live', Date.now());
  await readJson(await select(), 503);
  process.env.LIVE_SOCKET = path;
});

test('status, playback and redirect require session, current generation and worker freshness', async () => {
  for (const url of ['/api/live/status', '/live/stream?generation=2']) {
    await readJson(await h.request(url), 401);
  }
  setChannelLiveEnabled(id, true);
  const heartbeat = (generation) =>
    h.sameOrigin('/api/live/heartbeat', post({ page: false, playing: true, generation }));
  const activity = () =>
    db.prepare('SELECT player_active_at FROM live_state').get().player_active_at;
  for (const value of ['', 0, '02', '2&generation=2', '2.0', '1e1', '%32']) {
    await readJson(await stream(value), 400);
  }
  for (const value of [undefined, 0, '2', -1, 2.5]) await readJson(await heartbeat(value), 400);
  for (const state of ['starting', 'reconnecting', 'live']) {
    db.prepare(`UPDATE live_state SET generation=2,channel_id=?,status=?,worker_fresh_until=?,
      title='News',actual_height=360,player_active_at=NULL`).run(id, state, Date.now() + 5000);
    assert.deepEqual(await readJson(await status(), 200), {
      ok: true,
      status: state,
      generation: 2,
      channelId: id,
      title: 'News',
      actualHeight: 360,
    });
    await readJson(await heartbeat(1), 409);
    assert.equal(activity(), null);
    await readJson(await heartbeat(2), 200);
    assert.ok(activity());
    await readJson(await stream(1), 409);
    if (state !== 'live') await readJson(await stream(2), 409);
  }
  const response = await stream(2);
  for (const [file, internal] of [
    ['index.m3u8', 'index'],
    ['init.mp4', 'init'],
    ['segment.m4s', 'segment/42'],
  ]) {
    const base = `/live/hls/${file}?generation=`;
    const suffix = internal.startsWith('segment') ? '&seq=42' : '';
    const url = `${base}2${suffix}`;
    await readJson(await h.request(url), 401);
    await readJson(await h.request(`${base}1${suffix}`, { cookie }), 409);
    for (const invalid of [
      '02',
      '%32',
      '9007199254740992',
      '2&generation=2',
      '2&extra=1',
      '2&seq=0',
      '2&seq=9007199254740992',
      '2&seq=42&seq=42',
      suffix ? '2' : '2&seq=1',
    ])
      await readJson(await h.request(base + invalid, { cookie }), 400);
    const redirect = await h.request(url, { cookie });
    assert.equal(redirect.headers.get('X-Accel-Redirect'), `/protected_live/hls/2/${internal}`);
    assert.equal(redirect.headers.get('Cache-Control'), 'no-store');
  }
  assert.equal(response.headers.get('X-Accel-Redirect'), '/protected_live/2');
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(await response.text(), '');
  db.exec('UPDATE live_state SET worker_fresh_until=1, player_active_at=NULL');
  await readJson(await heartbeat(2), 409);
  assert.equal(activity(), null);
  await readJson(await stream(2), 409);
  assert.deepEqual(await readJson(await status(), 200), {
    ok: true,
    status: 'error',
    generation: 2,
    channelId: null,
    title: null,
    actualHeight: null,
  });
  setChannelLiveEnabled(id, false);
  await readJson(await heartbeat(3), 409);
  assert.equal((await readJson(await status(), 200)).status, 'idle');
});
