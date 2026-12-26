import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createHttpHarness } from './http-test-helpers.mjs';

const h = await createHttpHarness('live-discovery', {
  YTDLP_PROXY: 'http://user:secret@localhost:9000',
  PROXY_STATUS_PATH: '/unused',
});
const { db, seedChannel, readJson } = h;
const { recordLiveActivity, liveChannels, setChannelLiveEnabled } = await import(
  '../../src/catalog/live.ts'
);
const { startLiveCheck, recoverLiveChecks } = await import('../../src/catalog/live-discovery.ts');
const { fetchLiveStream, canStartYtdlp } = await import('../../src/infrastructure/ytdlp.ts');
test.beforeEach(h.cleanDatabase);
test.after(h.close);

function enable(name) {
  const channel = seedChannel({ name, displayName: name.toUpperCase() });
  setChannelLiveEnabled(channel.id, true);
  return channel;
}

test('live catalog is pinned for members and bakes only enabled channels with fresh broadcast state', async () => {
  await h.readRedirect(await h.request('/live'), '/login');
  const { id } = enable('news');
  seedChannel({ name: 'hidden' });
  db.prepare("UPDATE live_state SET status='live', channel_id=?, worker_fresh_until=?").run(
    id,
    Date.now() + 60000,
  );
  const guest = h.parseBaked(await h.readHtml(await h.request('/feed')));
  assert.ok(!guest['feed-page'].systemFeedLinks.some((link) => link.href === '/live'));
  for (const [role, lang, label] of [
    ['user', 'ru', 'Эфир'],
    ['admin', 'en', 'Live'],
  ]) {
    const cookie = h.sessionCookie(h.seedUser({ role }), { lang }).header;
    const feed = h.parseBaked(await h.readHtml(await h.request('/feed', { cookie })))['feed-page'];
    assert.deepEqual(
      feed.systemFeedLinks.filter((link) => link.href === '/live'),
      [{ href: '/live', label }],
    );
    const html = await h.readHtml(await h.request('/live', { cookie }));
    assert.match(html, /mount-dot-live-page/);
    const page = h.parseBaked(html)['live-page'];
    assert.equal(page.labels.title, label);
    assert.deepEqual(page.channels, [
      {
        id,
        name: 'NEWS',
        status: 'unknown',
        current: 1,
        title: null,
        checkedAt: null,
        pending: true,
      },
    ]);
    assert.doesNotMatch(html, /user:secret/);
    assert.doesNotMatch(JSON.stringify(page), /youtube\.com/);
  }
  db.exec('UPDATE live_state SET worker_fresh_until=1');
  assert.equal(liveChannels()[0].current, 0);
  assert.equal(db.prepare('SELECT page_active_at FROM live_state').get().page_active_at, null);
});

test('only explicit authenticated activity extends independent shared timestamps', async () => {
  const path = '/api/live/heartbeat';
  const list = '/api/live/channels';
  const { id } = enable('news');
  seedChannel({ name: 'hidden' });
  const users = Array.from({ length: 10 }, () => h.sessionCookie(h.seedUser()).header);
  const cookie = users[0];
  const post = { method: 'POST', cookie, json: { page: true, playing: false } };
  await readJson(await h.request(list), 401);
  await readJson(await h.sameOrigin(path, { ...post, cookie: '' }), 401);
  await readJson(await h.hostileOrigin(path, post), 403);
  for (const json of [null, {}, { page: true, playing: 1 }, { ...post.json, extra: true }]) {
    await readJson(await h.sameOrigin(path, { ...post, json }), 400);
  }
  await h.readHtml(await h.request('/', { cookie }));
  await h.readHtml(await h.request(`/channel/${id}`, { cookie }));
  const channels = async () => (await readJson(await h.request(list, { cookie }), 200)).channels;
  assert.deepEqual(await channels(), [
    {
      id,
      name: 'NEWS',
      status: 'unknown',
      checkedAt: null,
      title: null,
      current: 0,
      pending: true,
    },
  ]);
  const state = () => db.prepare('SELECT * FROM live_state').get();
  assert.equal(state().page_active_at, null);
  await readJson(await h.sameOrigin(path, { ...post, json: { page: false, playing: true } }), 400);
  const player = state().player_active_at;
  assert.equal(player, null);
  assert.equal(startLiveCheck(assert.fail), undefined);
  await Promise.all(
    users.map(async (cookie) => readJson(await h.sameOrigin(path, { ...post, cookie }), 200)),
  );
  assert.ok(state().page_active_at);
  assert.equal(state().player_active_at, player);
  assert.equal(state().status, 'idle');
  const gate = Promise.withResolvers();
  const pending = startLiveCheck(() => gate.promise);
  assert.equal((await channels())[0].status, 'checking');
  assert.equal(startLiveCheck(assert.fail), undefined);
  gate.resolve({ youtubeId: 'secret00001', title: 'News' });
  await pending;
  const result = await channels();
  assert.ok(result[0].checkedAt);
  assert.deepEqual(result, [
    {
      id,
      name: 'NEWS',
      status: 'live',
      title: 'News',
      checkedAt: result[0].checkedAt,
      current: 0,
      pending: false,
    },
  ]);
  assert.equal(startLiveCheck(assert.fail), undefined);
  assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n, 0);
});

test('manual discovery targets one enabled channel and coalesces requests without switching', async () => {
  const a = enable('news');
  const b = enable('other');
  const disabled = seedChannel({ name: 'disabled' });
  const cookie = h.sessionCookie(h.seedUser()).header;
  const second = h.sessionCookie(h.seedUser()).header;
  const path = '/api/live/check';
  const post = { method: 'POST', cookie, json: { channelId: a.id } };
  await readJson(await h.sameOrigin(path, { ...post, cookie: '' }), 401);
  await readJson(await h.hostileOrigin(path, post), 403);
  for (const json of [{}, { channelId: 1 }, { channelId: '2' }, { ...post.json, url: 'bad' }])
    await readJson(await h.sameOrigin(path, { ...post, json }), 400);
  await readJson(await h.sameOrigin(path, { ...post, json: { channelId: disabled.id } }), 404);
  recordLiveActivity(true, false);
  await startLiveCheck(async () => ({ youtubeId: 'secret00001', title: 'News' }));
  await startLiveCheck(async () => null);
  db.prepare(
    "UPDATE live_state SET status='live', channel_id=?, generation=9, page_active_at=NULL",
  ).run(a.id);
  await readJson(await h.sameOrigin(path, post), 202);
  await readJson(await h.sameOrigin(path, post), 429);
  const gate = Promise.withResolvers();
  const check = startLiveCheck(async (url) => {
    assert.equal(url, a.url);
    await gate.promise;
    return null;
  });
  await readJson(await h.sameOrigin(path, { ...post, cookie: second }), 202);
  assert.equal(startLiveCheck(assert.fail), undefined);
  gate.resolve();
  await check;
  assert.ok(liveChannels().every((row) => row.status === 'offline'));
  assert.equal(
    db.prepare("SELECT generation FROM live_state WHERE status='live'").get().generation,
    9,
  );
  await readJson(await h.sameOrigin(path, { ...post, json: { channelId: b.id } }), 202);
  await startLiveCheck(async (url) => {
    assert.equal(url, b.url);
    return null;
  });
});

test('cached live expires at five minutes and a finished broadcast goes offline', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  enable('news');
  recordLiveActivity(true, false);
  await startLiveCheck(async () => ({ youtubeId: 'secret00001', title: 'News' }));
  now += 299999;
  recordLiveActivity(true, false);
  assert.equal(liveChannels()[0].pending, false);
  assert.equal(startLiveCheck(assert.fail), undefined);
  now++;
  assert.equal(liveChannels()[0].pending, true);
  await startLiveCheck(async () => null);
  assert.equal(liveChannels()[0].status, 'offline');
  assert.equal(liveChannels()[0].pending, false);
});

test('only the active player channel skips live rechecks until worker expiry', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const a = enable('news');
  const b = enable('other');
  recordLiveActivity(true, false);
  await startLiveCheck(async () => ({ youtubeId: 'secret00001', title: 'News' }));
  await startLiveCheck(async () => ({ youtubeId: 'secret00002', title: 'Other' }));
  now += 300000;
  recordLiveActivity(true, false);
  for (const status of ['starting', 'live', 'reconnecting']) {
    db.prepare('UPDATE live_state SET channel_id=?, status=?, worker_fresh_until=?').run(
      a.id,
      status,
      now + 1,
    );
    assert.equal(liveChannels().find((row) => row.id === a.id).pending, false);
    if (status === 'starting') {
      await startLiveCheck(async (url) => {
        assert.equal(url, b.url);
        return null;
      });
      assert.equal(liveChannels().find((row) => row.id === b.id).status, 'offline');
    }
    assert.equal(startLiveCheck(assert.fail), undefined);
  }
  now++;
  assert.equal(liveChannels().find((row) => row.id === a.id).pending, true);
  await startLiveCheck(async () => ({ youtubeId: 'secret00003', title: 'New broadcast' }));
  assert.equal(liveChannels().find((row) => row.id === a.id).title, 'New broadcast');
});

test('opening live with expired results triggers one shared check on the first visible heartbeat', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { id } = enable('news');
  const cookie = h.sessionCookie(h.seedUser()).header;
  db.prepare(`INSERT INTO channel_live_status(channel_id,status,checked_at,check_started_at)
              VALUES (?,'error',?,?)`).run(id, now - 299999, now - 301000);
  assert.equal(liveChannels()[0].pending, false);
  now++;
  const page = h.parseBaked(await h.readHtml(await h.request('/live', { cookie })))['live-page'];
  assert.equal(page.channels[0].pending, true);
  assert.equal(startLiveCheck(assert.fail), undefined);
  await readJson(
    await h.sameOrigin('/api/live/heartbeat', {
      cookie,
      method: 'POST',
      json: { page: true, playing: false },
    }),
    200,
  );
  const task = startLiveCheck(async () => null);
  assert.equal(liveChannels()[0].status, 'checking');
  assert.equal(liveChannels()[0].pending, true);
  assert.equal(startLiveCheck(assert.fail), undefined);
  await task;
  assert.equal(liveChannels()[0].pending, false);
  assert.equal(liveChannels()[0].status, 'offline');
});

test('long sweeps use oldest result first and expire page activity at exactly 60s', async (t) => {
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const a = enable('a');
  const b = enable('b');
  const c = enable('c');
  const seen = [];
  const check = () =>
    startLiveCheck(async (url) => {
      seen.push(url);
      return null;
    });
  recordLiveActivity(true, false);
  const first = check();
  now += 5000;
  await first;
  assert.equal(liveChannels()[0].status, 'offline');
  now += 54999;
  await check();
  now++;
  assert.equal(check(), undefined);
  now += 245000;
  recordLiveActivity(true, false);
  await check();
  await check();
  assert.deepEqual(seen, [a.url, b.url, c.url, a.url]);
  now += 54998;
  assert.equal(check(), undefined);
  now++;
  await check();
  assert.equal(seen[4], b.url);
});

test('disabling invalidates in-flight work even after re-enable; restart clears checking', async () => {
  const { id } = enable('a');
  recordLiveActivity(true, false);
  const gate = Promise.withResolvers();
  const pending = startLiveCheck(() => gate.promise);
  setChannelLiveEnabled(id, false);
  assert.deepEqual(liveChannels(), []);
  setChannelLiveEnabled(id, true);
  gate.resolve({ youtubeId: 'secret00001', title: 'secret' });
  await pending;
  assert.equal(liveChannels()[0].status, 'unknown');
  db.prepare(
    "INSERT INTO channel_live_status(channel_id,status,check_started_at) VALUES (?,'checking',1)",
  ).run(id);
  assert.equal(liveChannels()[0].status, 'error');
  recoverLiveChecks();
  assert.equal(liveChannels()[0].status, 'error');
  await startLiveCheck(async () => null);
  assert.equal(liveChannels()[0].status, 'offline');
});

test('discovery finishes a sweep while a download holds the only queue permit', async () => {
  const { downloadVideo, setYtdlpLimit } = await import('../../src/infrastructure/ytdlp.ts');
  const { pollLiveChannels } = await import('../../src/catalog/live-discovery.ts');
  const release = join(h.temporaryDirectory, 'release');
  await writeFile(
    join(h.temporaryDirectory, 'bin', 'yt-dlp'),
    `#!${process.execPath}
    const fs = require('node:fs');
    if (process.argv.includes('--flat-playlist')) {
      console.log('{"entries":[]}');
    } else {
      const end = Date.now() + 5000;
      const timer = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(release)}) && Date.now() < end) return;
        clearInterval(timer);
        console.log(42);
      }, 10);
    }`,
  );
  enable('first');
  enable('second');
  recordLiveActivity(true, false);
  setYtdlpLimit(1);
  let finished = false;
  const download = downloadVideo('active00001', h.temporaryDirectory).finally(() => {
    finished = true;
  });
  try {
    await pollLiveChannels(() => false);
    assert.deepEqual(
      liveChannels().map((row) => row.status),
      ['offline', 'offline'],
    );
    assert.equal(finished, false);
  } finally {
    await writeFile(release, '');
    setYtdlpLimit(2);
    assert.equal(await download, 42);
  }
});

test('discovery checks streams, confirms newest live metadata and backs off on proxy failure', async (t) => {
  const seed = join(h.temporaryDirectory, 'bin', 'yt-dlp');
  await writeFile(
    seed,
    `#!${process.execPath}
    const args = process.argv.slice(2);
    if (!args.includes('--skip-download') || !args.includes('--ignore-config') ||
        !args.includes(process.env.YTDLP_PROXY)) process.exit(1);
    const last = args.at(-1);
    const live = (id, release_timestamp) => ({ id, live_status:'is_live', release_timestamp,
      title:'Live', url:'https://secret' });
    if (args.includes('--flat-playlist')) {
      if (!last.endsWith('/streams') || args[args.indexOf('--playlist-end')+1] !== '20') process.exit(1);
      if (last.includes('@broken')) {
        console.error('ProxyError: secret'); process.exit(1);
      }
      const entries = [{live_status:'is_upcoming'}, {live_status:'was_live'}];
      if (!last.includes('@past')) entries.push(live('older000001'),live('newer000001'));
      console.log(JSON.stringify({ entries }));
    } else {
      if (!args.includes('--dump-json') || !last.endsWith('newer000001')) process.exit(1);
      console.log(JSON.stringify(live('older000001',JSON.parse(process.env.TEST_FIRST_START ?? '1'))));
      console.log(JSON.stringify(live('newer000001',2)));
    }`,
  );
  const inspect = (url) => fetchLiveStream(url, () => true);
  await assert.rejects(inspect('https://other.example/@a'), /invalid channel/);
  assert.equal(await inspect('https://youtube.com/@past'), null);
  assert.deepEqual(await inspect('https://youtube.com/@current/videos'), {
    youtubeId: 'newer000001',
    title: 'Live',
  });
  for (const start of ['null', '2']) {
    process.env.TEST_FIRST_START = start;
    await assert.rejects(inspect('https://youtube.com/@current'), /unknown_start_time/);
  }
  delete process.env.TEST_FIRST_START;
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const channel = enable('current');
  recordLiveActivity(true, false);
  const pending = startLiveCheck(fetchLiveStream);
  now += 60000;
  await pending;
  assert.equal(liveChannels()[0].status, 'unknown');
  assert.equal(liveChannels()[0].checkedAt, null);
  assert.equal(startLiveCheck(assert.fail), undefined);
  recordLiveActivity(true, false);
  await startLiveCheck(fetchLiveStream);
  assert.equal(liveChannels()[0].status, 'live');
  setChannelLiveEnabled(channel.id, false);
  enable('broken');
  recordLiveActivity(true, false);
  await startLiveCheck(fetchLiveStream);
  assert.equal(canStartYtdlp(), false);
  assert.equal(liveChannels()[0].status, 'error');
  assert.equal(startLiveCheck(assert.fail), undefined);
  assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n, 0);
});

test('production worker owns one check through shutdown and starts no follow-up', async () => {
  const { createWorkerRuntime } = await import('../../src/worker.ts');
  await writeFile(
    join(h.temporaryDirectory, 'bin', 'yt-dlp'),
    `#!/bin/sh
echo '{"entries":[]}'
`,
  );
  enable('first');
  enable('second');
  recordLiveActivity(true, false);
  const runtime = createWorkerRuntime();
  runtime.start();
  const statuses = () => liveChannels().map((row) => row.status);
  const initial = statuses();
  await runtime.stop('SIGTERM');
  assert.deepEqual(initial, ['checking', 'unknown']);
  assert.deepEqual(statuses(), ['offline', 'unknown']);
});
