import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import test from 'node:test';
import { card, feedPagerState } from './frontend-browser-test-states.mjs';
import { createHttpHarness } from './http-test-helpers.mjs';

const h = await createHttpHarness('download-feed');
const { loadFeedPage } = await import('../../src/catalog/feed.ts');
const { createWorkerRuntime } = await import('../../src/worker.ts');
const queue = await import('../../src/queue/repository.ts');
const mutations = await import('../../src/catalog/video-mutations.ts');

test.beforeEach(() => h.cleanDatabase());
test.after(async () => h.close());

for (const kind of ['video', 'audio']) {
  test(`${kind} retry stays visible to guest polling until publication`, async () => {
    const channel = h.seedChannel({ name: `retry-${kind}`, guestVisible: true });
    const other = kind === 'video' ? 'audio' : 'video';
    const { youtubeId, uid } = h.seedVideo({ channelId: channel.id, [`${other}Status`]: 'ready' });
    queue.requestMedia(youtubeId, kind);
    let attempts = 0;
    const download = async (id, dir) => {
      if (++attempts === 1) throw new Error('temporary');
      await writeFile(`${dir}/${id}.${kind === 'video' ? 'mp4' : 'm4a'}`, 'media');
      return 0;
    };
    const worker = createWorkerRuntime({
      ...queue,
      ...mutations,
      mediaDir: h.mediaDirectory,
      readLimits: () => ({ media_slots: 1, ytdlp_limit: 1 }),
      setYtdlpLimit() {},
      canStartYtdlp: () => true,
      downloadVideo: download,
      downloadAudio: download,
      async remuxAudio() {},
      async fetchChapters() {
        throw new Error('chapters unavailable');
      },
      error() {},
    });
    for (const [attempt, status, media] of [
      [1, 'pending', 'queued'],
      [2, 'done', 'ready'],
    ]) {
      assert.equal(await worker.runNextJob('media'), true);
      const job = h.db.prepare('SELECT status, attempts FROM jobs').get();
      const row = h.db
        .prepare('SELECT video_status, audio_status FROM videos WHERE uid=?')
        .get(uid);
      const api = await h.readJson(await h.noOrigin(`/api/status?ids=${uid}`), 200);
      assert.deepEqual(
        { ...job, ...row, api },
        {
          status,
          attempts: attempt,
          [`${kind}_status`]: media,
          [`${other}_status`]: 'ready',
          api: { [uid]: { [kind]: media, [other]: 'ready' } },
        },
      );
    }
  });
}

test('marked Shorts are absent from feeds and direct access for guests and users', async () => {
  const channel = h.seedChannel({ name: 'public-shorts', guestVisible: true });
  const hidden = h.seedVideo({ channelId: channel.id, videoStatus: 'ready', audioStatus: 'ready' });
  const visible = h.seedVideo({ channelId: channel.id });
  h.seedTag(channel.id, 'topic');
  h.db
    .prepare("UPDATE videos SET short_marked_at = '2000-01-01T00:00:00Z' WHERE uid = ?")
    .run(hidden.uid);
  const session = h.sessionCookie(h.seedUser({ login: 'shorts-viewer' }));
  for (const cookie of [undefined, session.header]) {
    const opts = cookie ? { cookie } : {};
    const cards = await h.readJson(await h.noOrigin('/api/feed/cards', opts), 200);
    assert.deepEqual(
      cards.cards.map((item) => item.uid),
      [visible.uid],
    );
    assert.equal(cards.total, 1);
    for (const path of [
      `/v/${hidden.uid}`,
      `/a/${hidden.uid}`,
      `/media/v/${hidden.uid}`,
      `/media/a/${hidden.uid}`,
      `/t/${hidden.uid}`,
    ]) {
      await h.readText(await h.noOrigin(path, opts), 404);
    }
    assert.deepEqual(
      await h.readJson(await h.noOrigin(`/api/status?ids=${hidden.uid}`, opts), 200),
      {},
    );
    await h.readJson(
      await h.sameOrigin('/api/download', {
        ...opts,
        method: 'POST',
        json: { uid: hidden.uid, type: 'video' },
      }),
      404,
    );
  }
  assert.deepEqual(
    await h
      .readJson(
        await h.noOrigin('/api/since?t=0', {
          cookie: session.header,
        }),
        200,
      )
      .then((rows) => rows.map((item) => item.uid)),
    [visible.uid],
  );
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM jobs').get().n, 0);
});

test('download rejects invalid JSON, uid/type, missing videos, and hostile origins', async () => {
  const channel = h.seedChannel({ name: 'public-invalid', guestVisible: true });
  const video = h.seedVideo({ channelId: channel.id });
  const before = h.mutableDatabaseSnapshot();

  assert.deepEqual(
    await h.readJson(
      await h.noOrigin('/api/download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{',
      }),
      400,
    ),
    { error: 'invalid json' },
  );
  assert.deepEqual(
    await h.readJson(
      await h.noOrigin('/api/download', {
        method: 'POST',
        json: { uid: 'bad', type: 'video' },
      }),
      400,
    ),
    { error: 'invalid request' },
  );
  assert.deepEqual(
    await h.readJson(
      await h.noOrigin('/api/download', {
        method: 'POST',
        json: { uid: video.uid, type: 'subtitle' },
      }),
      400,
    ),
    { error: 'invalid request' },
  );
  assert.deepEqual(
    await h.readJson(
      await h.noOrigin('/api/download', {
        method: 'POST',
        json: { uid: 'missinguid0000000', type: 'video' },
      }),
      404,
    ),
    { error: 'not found' },
  );
  assert.deepEqual(
    await h.readJson(
      await h.hostileOrigin('/api/download', {
        method: 'POST',
        json: { uid: video.uid, type: 'video' },
      }),
      403,
    ),
    { error: 'forbidden' },
  );
  assert.deepEqual(h.mutableDatabaseSnapshot(), before);
});

test('session politics switch filters only authenticated All feed before pagination', async () => {
  const regular = h.seedChannel({ name: 'regular', guestVisible: true });
  const politics = h.seedChannel({ name: 'political', guestVisible: true });
  h.seedTag(politics.id, 'политика');
  h.seedTag(politics.id, 'topic');
  const politicalVideo = h.seedVideo({ channelId: politics.id, videoStatus: 'ready' });
  const regularUids = [];
  for (let index = 0; index < 43; index++) {
    regularUids.push(h.seedVideo({ channelId: regular.id }).uid);
  }
  const session = h.sessionCookie(h.seedUser({ login: 'politics-viewer' }), {
    lang: 'en',
    sidebarMode: 'tags',
  });
  const before = await h.readJson(
    await h.noOrigin('/api/feed/cards?tag=all', { cookie: session.header }),
    200,
  );
  assert.equal(before.total, 44);
  assert.deepEqual(
    await h.readJson(
      await h.sameOrigin('/api/feed/politics', {
        method: 'POST',
        cookie: session.header,
        json: { showPolitics: false },
      }),
      200,
    ),
    { ok: true, showPolitics: false },
  );
  assert.equal(h.sessions.getSession(session.sid).data.showPolitics, false);
  assert.equal(h.sessions.getSession(session.sid).data.sidebarMode, 'tags');
  const first = await h.readJson(
    await h.noOrigin('/api/feed/cards?tag=all', { cookie: session.header }),
    200,
  );
  const second = await h.readJson(
    await h.noOrigin('/api/feed/cards?tag=all&page=2', { cookie: session.header }),
    200,
  );
  assert.equal(first.total, 43);
  assert.equal(first.pageCount, 2);
  assert.equal(first.cards.length, 42);
  assert.equal(second.cards.length, 1);
  assert.equal(second.page, 2);
  assert.ok(regularUids.includes(second.cards[0].uid));
  assert.ok(![...first.cards, ...second.cards].some((card) => card.uid === politicalVideo.uid));
  const baked = h.parseBaked(
    await h.readHtml(await h.noOrigin('/feed?page=2', { cookie: session.header })),
  );
  assert.equal(baked['nav-controls'].showPolitics, false);
  assert.equal(baked['feed-card-pager'].total, 43);
  assert.equal(baked['feed-card-pager'].cards.length, 1);
  const topic = await h.readJson(
    await h.noOrigin('/api/feed/cards?tag=topic', { cookie: session.header }),
    200,
  );
  assert.deepEqual(
    topic.cards.map((card) => card.uid),
    [politicalVideo.uid],
  );
  const ready = await h.readJson(
    await h.noOrigin('/api/feed/cards?tag=ready', { cookie: session.header }),
    200,
  );
  assert.ok(ready.cards.some((card) => card.uid === politicalVideo.uid));
  const channel = await h.readJson(
    await h.noOrigin(`/api/feed/cards?channelId=${politics.id}`, { cookie: session.header }),
    200,
  );
  assert.deepEqual(
    channel.cards.map((card) => card.uid),
    [politicalVideo.uid],
  );
  const guest = await h.readJson(await h.noOrigin('/api/feed/cards?tag=all'), 200);
  assert.equal(guest.total, 44);
  assert.equal(
    h.parseBaked(await h.readHtml(await h.noOrigin('/feed')))['nav-controls'].isGuest,
    true,
  );
  assert.equal(
    h.parseBaked(await h.readHtml(await h.noOrigin('/login')))['nav-controls'].isGuest,
    true,
  );
  await h.readJson(
    await h.sameOrigin('/api/feed/politics', {
      method: 'POST',
      cookie: session.header,
      json: { showPolitics: true },
    }),
    200,
  );
  const restored = await h.readJson(
    await h.noOrigin('/api/feed/cards?tag=all', { cookie: session.header }),
    200,
  );
  assert.equal(restored.total, 44);
});

test('politics preference requires a session, valid boolean and same-origin request', async () => {
  const session = h.sessionCookie(h.seedUser({ login: 'politics-validation' }));
  assert.deepEqual(
    await h.readJson(
      await h.sameOrigin('/api/feed/politics', { method: 'POST', json: { showPolitics: false } }),
      401,
    ),
    { error: 'unauthorized' },
  );
  for (const json of [{ showPolitics: 'false' }, { showPolitics: false, extra: true }, {}]) {
    assert.deepEqual(
      await h.readJson(
        await h.sameOrigin('/api/feed/politics', {
          method: 'POST',
          cookie: session.header,
          json,
        }),
        400,
      ),
      { error: 'invalid request' },
    );
  }
  assert.deepEqual(
    await h.readJson(
      await h.noOrigin('/api/feed/politics', {
        method: 'POST',
        cookie: session.header,
        headers: { 'Content-Type': 'application/json' },
        body: '{',
      }),
      400,
    ),
    { error: 'invalid json' },
  );
  assert.deepEqual(
    await h.readJson(
      await h.hostileOrigin('/api/feed/politics', {
        method: 'POST',
        cookie: session.header,
        json: { showPolitics: false },
      }),
      403,
    ),
    { error: 'forbidden' },
  );
  assert.equal(h.sessions.getSession(session.sid).data.showPolitics, undefined);
});

test('guest download sees public videos while an authenticated user can queue private videos', async () => {
  const publicChannel = h.seedChannel({ name: 'public-download', guestVisible: true });
  const privateChannel = h.seedChannel({ name: 'private-download' });
  const publicVideo = h.seedVideo({ channelId: publicChannel.id });
  const privateVideo = h.seedVideo({ channelId: privateChannel.id });
  const user = h.seedUser({ login: 'download-user' });
  const session = h.sessionCookie(user);

  assert.deepEqual(
    await h.readJson(
      await h.noOrigin('/api/download', {
        method: 'POST',
        json: { uid: privateVideo.uid, type: 'video' },
      }),
      404,
    ),
    { error: 'not found' },
  );
  assert.equal(h.db.prepare('SELECT COUNT(*) AS count FROM jobs').get().count, 0);

  assert.deepEqual(
    await h.readJson(
      await h.noOrigin('/api/download', {
        method: 'POST',
        json: { uid: publicVideo.uid, type: 'video' },
      }),
      200,
    ),
    { ok: true, status: 'queued' },
  );
  assert.deepEqual(
    await h.readJson(
      await h.sameOrigin('/api/download', {
        method: 'POST',
        cookie: session.header,
        json: { uid: privateVideo.uid, type: 'audio' },
      }),
      200,
    ),
    { ok: true, status: 'queued' },
  );

  assert.deepEqual(
    {
      ...h.db
        .prepare('SELECT video_status, audio_status FROM videos WHERE id = ?')
        .get(publicVideo.id),
    },
    { video_status: 'queued', audio_status: 'none' },
  );
  assert.deepEqual(
    {
      ...h.db
        .prepare('SELECT video_status, audio_status FROM videos WHERE id = ?')
        .get(privateVideo.id),
    },
    { video_status: 'none', audio_status: 'queued' },
  );
  assert.deepEqual(
    h.db
      .prepare('SELECT type, payload FROM jobs ORDER BY id')
      .all()
      .map((row) => ({ ...row })),
    [
      { type: 'download_video', payload: JSON.stringify({ youtubeId: publicVideo.youtubeId }) },
      { type: 'download_audio', payload: JSON.stringify({ youtubeId: privateVideo.youtubeId }) },
    ],
  );
});

test('none and expired media queue once, orphaned statuses recover and ready stays untouched', async () => {
  const channel = h.seedChannel({ name: 'download-state', guestVisible: true });
  const none = h.seedVideo({ channelId: channel.id, videoStatus: 'none' });
  const expired = h.seedVideo({ channelId: channel.id, audioStatus: 'expired' });

  for (const [uid, type] of [
    [none.uid, 'video'],
    [expired.uid, 'audio'],
  ]) {
    assert.deepEqual(
      await h.readJson(
        await h.noOrigin('/api/download', { method: 'POST', json: { uid, type } }),
        200,
      ),
      { ok: true, status: 'queued' },
    );
  }
  assert.equal(h.db.prepare('SELECT COUNT(*) AS count FROM jobs').get().count, 2);
  assert.equal(
    h.db.prepare('SELECT video_status FROM videos WHERE id = ?').get(none.id).video_status,
    'queued',
  );
  assert.equal(
    h.db.prepare('SELECT audio_status FROM videos WHERE id = ?').get(expired.id).audio_status,
    'queued',
  );

  for (const status of ['queued', 'downloading', 'ready']) {
    const video = h.seedVideo({ channelId: channel.id, videoStatus: status });
    const jobsBefore = h.db.prepare('SELECT COUNT(*) AS count FROM jobs').get().count;
    const expected = status === 'ready' ? 'ready' : 'queued';
    assert.deepEqual(
      await h.readJson(
        await h.noOrigin('/api/download', {
          method: 'POST',
          json: { uid: video.uid, type: 'video' },
        }),
        200,
      ),
      { ok: true, status: expected },
    );
    assert.equal(
      h.db.prepare('SELECT COUNT(*) AS count FROM jobs').get().count,
      jobsBefore + Number(status !== 'ready'),
    );
    assert.equal(
      h.db.prepare('SELECT video_status FROM videos WHERE id = ?').get(video.id).video_status,
      expected,
    );
  }
});

test('manual requests promote pending media only, including retries, without duplicates', async () => {
  const channel = h.seedChannel({ name: 'priority', guestVisible: true });
  const { uid, youtubeId } = h.seedVideo({ channelId: channel.id, videoStatus: 'queued' });
  const pending = h.seedJob({ youtubeId });
  const retry = h.seedJob({ youtubeId, type: 'download_audio', attempts: 1 });
  const request = async (type) =>
    h.readJson(await h.noOrigin('/api/download', { method: 'POST', json: { uid, type } }), 200);
  const rows = () =>
    h.db
      .prepare('SELECT id,priority,attempts FROM jobs ORDER BY id')
      .all()
      .map(({ id, priority, attempts }) => [id, priority, attempts]);
  assert.equal((await request('video')).status, 'queued');
  assert.deepEqual(rows(), [
    [pending.id, 10, 0],
    [retry.id, 0, 1],
  ]);
  assert.equal((await request('audio')).status, 'queued');
  assert.deepEqual(rows(), [
    [pending.id, 10, 0],
    [retry.id, 10, 1],
  ]);
  h.db.prepare("UPDATE jobs SET status='processing', priority=0 WHERE id=?").run(pending.id);
  h.db.prepare("UPDATE videos SET video_status='downloading' WHERE uid=?").run(uid);
  assert.equal((await request('video')).status, 'downloading');
  assert.deepEqual(rows(), [
    [pending.id, 0, 0],
    [retry.id, 10, 1],
  ]);
});

test('two manual requests create one priority 10 job', async () => {
  const channel = h.seedChannel({ name: 'double', guestVisible: true });
  const { uid } = h.seedVideo({ channelId: channel.id });
  const send = () => h.noOrigin('/api/download', { method: 'POST', json: { uid, type: 'audio' } });
  for (const response of await Promise.all([send(), send()])) {
    assert.deepEqual(await h.readJson(response, 200), { ok: true, status: 'queued' });
  }
  assert.deepEqual(
    h.db
      .prepare('SELECT priority FROM jobs')
      .all()
      .map((row) => row.priority),
    [10],
  );
});

test('play rejects invalid JSON, uid/kind, and missing videos without changing SQLite', async () => {
  const before = h.mutableDatabaseSnapshot();
  assert.deepEqual(
    await h.readJson(
      await h.noOrigin('/api/play', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{',
      }),
      400,
    ),
    { error: 'invalid json' },
  );
  assert.deepEqual(
    await h.readJson(
      await h.noOrigin('/api/play', {
        method: 'POST',
        json: { uid: 'bad', kind: 'video' },
      }),
      400,
    ),
    { error: 'invalid request' },
  );
  assert.deepEqual(
    await h.readJson(
      await h.noOrigin('/api/play', {
        method: 'POST',
        json: { uid: 'missinguid0000000', kind: 'subtitle' },
      }),
      400,
    ),
    { error: 'invalid request' },
  );
  assert.deepEqual(
    await h.readJson(
      await h.noOrigin('/api/play', {
        method: 'POST',
        json: { uid: 'missinguid0000000', kind: 'video' },
      }),
      404,
    ),
    { error: 'not found' },
  );
  assert.deepEqual(h.mutableDatabaseSnapshot(), before);
});

test('play requires guest readiness, deduplicates counts, and returns 429 with Retry-After', async () => {
  const publicChannel = h.seedChannel({ name: 'public-play', guestVisible: true });
  const privateChannel = h.seedChannel({ name: 'private-play' });
  const ready = h.seedVideo({
    channelId: publicChannel.id,
    videoStatus: 'ready',
    audioStatus: 'none',
  });
  const notReady = h.seedVideo({ channelId: publicChannel.id });
  const privateReady = h.seedVideo({ channelId: privateChannel.id, videoStatus: 'ready' });
  const headers = { 'X-Real-IP': '203.0.113.50' };

  assert.deepEqual(
    await h.readJson(
      await h.noOrigin('/api/play', {
        method: 'POST',
        headers,
        json: { uid: notReady.uid, kind: 'video' },
      }),
      404,
    ),
    { error: 'not found' },
  );
  assert.deepEqual(
    await h.readJson(
      await h.noOrigin('/api/play', {
        method: 'POST',
        headers,
        json: { uid: ready.uid, kind: 'audio' },
      }),
      404,
    ),
    { error: 'not found' },
  );
  assert.deepEqual(
    await h.readJson(
      await h.noOrigin('/api/play', {
        method: 'POST',
        headers,
        json: { uid: privateReady.uid, kind: 'video' },
      }),
      404,
    ),
    { error: 'not found' },
  );

  assert.deepEqual(
    await h.readJson(
      await h.noOrigin('/api/play', {
        method: 'POST',
        headers,
        json: { uid: ready.uid, kind: 'video' },
      }),
      200,
    ),
    { ok: true, recorded: true },
  );
  for (let request = 1; request < 30; request++) {
    assert.deepEqual(
      await h.readJson(
        await h.noOrigin('/api/play', {
          method: 'POST',
          headers,
          json: { uid: ready.uid, kind: 'video' },
        }),
        200,
      ),
      { ok: true, recorded: false },
    );
  }
  const limited = await h.noOrigin('/api/play', {
    method: 'POST',
    headers,
    json: { uid: ready.uid, kind: 'video' },
  });
  assert.equal(limited.headers.get('retry-after'), '3600');
  assert.deepEqual(await h.readJson(limited, 429), { error: 'rate limited' });
  assert.deepEqual(
    { ...h.db.prepare('SELECT kind, play_count FROM video_play_counts').get() },
    { kind: 'video', play_count: 1 },
  );

  const user = h.seedUser({ login: 'play-user' });
  const session = h.sessionCookie(user);
  assert.deepEqual(
    await h.readJson(
      await h.sameOrigin('/api/play', {
        method: 'POST',
        cookie: session.header,
        json: { uid: privateReady.uid, kind: 'video' },
      }),
      200,
    ),
    { ok: true, recorded: true },
  );
  assert.equal(
    h.db.prepare('SELECT SUM(play_count) AS count FROM video_play_counts').get().count,
    2,
  );
});

test('status silently skips invalid, missing, and private guest uids', async () => {
  const publicChannel = h.seedChannel({ name: 'public-status', guestVisible: true });
  const privateChannel = h.seedChannel({ name: 'private-status' });
  const publicVideo = h.seedVideo({
    channelId: publicChannel.id,
    videoStatus: 'ready',
    audioStatus: 'queued',
  });
  const privateVideo = h.seedVideo({
    channelId: privateChannel.id,
    videoStatus: 'downloading',
    audioStatus: 'ready',
  });
  const user = h.seedUser({ login: 'status-user' });
  const session = h.sessionCookie(user);
  const before = h.mutableDatabaseSnapshot();
  const ids = [publicVideo.uid, privateVideo.uid, 'bad', 'missinguid0000000'].join(',');

  assert.deepEqual(await h.readJson(await h.noOrigin(`/api/status?ids=${ids}`), 200), {
    [publicVideo.uid]: { video: 'ready', audio: 'queued' },
  });
  assert.deepEqual(
    await h.readJson(await h.noOrigin(`/api/status?ids=${ids}`, { cookie: session.header }), 200),
    {
      [publicVideo.uid]: { video: 'ready', audio: 'queued' },
      [privateVideo.uid]: { video: 'downloading', audio: 'ready' },
    },
  );
  assert.deepEqual(h.mutableDatabaseSnapshot(), before);
});

test('browser pager fixture matches the serialized public card and initial state', async () => {
  const channel = h.seedChannel({ name: 'Alpha', guestVisible: true });
  const video = card({ channelId: channel.id });
  h.seedVideo(video);
  const cookie = h.sessionCookie(h.seedUser()).header;
  const baked = h.parseBaked(await h.readHtml(await h.noOrigin('/feed', { cookie })));
  assert.deepEqual(baked['feed-card-pager'], feedPagerState({ cards: [video] }));
});

async function comparePage(path, query, options = {}, id = 'feed-card-pager') {
  const baked = h.parseBaked(await h.readHtml(await h.noOrigin(path, options)))[id];
  const { cards, page, pageSize, pageCount, total } = baked;
  const api = await h.readJson(await h.noOrigin(`/api/feed/cards?${query}`, options), 200);
  assert.deepEqual(api, { ok: true, cards, page, pageSize, pageCount, total });
  for (const card of cards) {
    assert.ok(!('youtubeId' in card || 'chapters' in card));
  }
  return api;
}

test('manual pagination and since retain videos after channel deletion', async () => {
  const channel = h.seedChannel({ guestVisible: true });
  const orphan = h.seedVideo({ channelId: channel.id, sourceType: 'manual' });
  h.db.prepare("UPDATE videos SET created_at = '2000-01-01' WHERE uid = ?").run(orphan.uid);
  h.db.prepare('DELETE FROM channels WHERE id = ?').run(channel.id);
  for (let i = 0; i < 42; i++) h.seedVideo({ channelId: 1, sourceType: 'manual' });

  const user = { cookie: h.sessionCookie(h.seedUser()).header };
  const first = await comparePage('/feed/manual', 'tag=manual&page=1', user);
  assert.equal(first.page, 1);
  assert.equal(first.cards.length, 42);
  assert.ok(first.cards.every((item) => item.uid !== orphan.uid));
  const last = await comparePage('/feed/manual?page=2', 'tag=manual&page=2', user);
  assert.equal(last.total, 43);
  assert.equal(last.pageCount, 2);
  assert.equal(last.cards.length, 1);
  assert.equal(last.cards[0].uid, orphan.uid);
  assert.equal(last.cards[0].channelId, null);
  const rows = await h.readJson(await h.noOrigin('/api/since?t=0&tag=manual', user), 200);
  assert.deepEqual(rows.at(-1), last.cards[0]);
  const guest = await comparePage('/feed', 'tag=manual');
  assert.ok(!guest.cards.some((card) => card.uid === orphan.uid));
  assert.deepEqual(await h.readJson(await h.noOrigin(`/api/status?ids=${orphan.uid}`), 200), {});
});

test('feed loader normalizes page numbers before calculating offsets', () => {
  const channel = h.seedChannel({ guestVisible: true });
  for (let i = 0; i < 43; i++) h.seedVideo({ channelId: channel.id });
  for (const mode of ['guest', 'user']) {
    const load = (page) => loadFeedPage(mode, { page, tag: 'all', channelId: 0 });
    const first = load(1);
    for (const page of [-1, 0, NaN, Infinity, 1.5]) assert.deepEqual(load(page), first);
    assert.deepEqual(load(2.5), load(2));
  }
});

test('feed pages, since, player and admin retain distinct visibility and timestamp rules', async () => {
  const visible = h.seedChannel({ name: 'visible', guestVisible: true });
  const hidden = h.seedChannel({ name: 'hidden', guestVisible: false });
  h.seedTag(visible.id, 'topic');
  h.seedTag(hidden.id, 'topic');
  h.seedTag(hidden.id, 'политика');
  const chapters = [{ title: 'Intro', start: 0, end: 12 }];
  const audio = h.seedVideo({ channelId: visible.id, audioStatus: 'ready', chapters });
  const manual = h.seedVideo({ channelId: hidden.id, sourceType: 'manual', date: '2026-09-01' });
  const short = h.seedVideo({ channelId: visible.id, videoStatus: 'queued' });
  h.db.prepare("UPDATE videos SET short_marked_at = '2026-08-10' WHERE uid = ?").run(short.uid);
  h.db
    .prepare("UPDATE videos SET created_at = '2026-08-01', ready_at = '2026-08-20' WHERE uid = ?")
    .run(audio.uid);
  h.db.prepare("UPDATE videos SET created_at = '2026-08-18' WHERE uid = ?").run(manual.uid);
  const user = {
    cookie: h.sessionCookie(h.seedUser({ role: 'admin' }), { lang: 'en', showPolitics: false })
      .header,
  };
  const uids = (rows) => rows.map((row) => row.uid);
  for (const [tag, expected] of [
    ['all', [audio.uid]],
    ['topic', [manual.uid, audio.uid]],
    ['manual', [manual.uid]],
    ['ready', [audio.uid]],
    ['missing', []],
  ]) {
    const result = await comparePage(`/feed/${tag}?page=9`, `tag=${tag}&page=9`, user);
    assert.deepEqual(uids(result.cards), expected);
    assert.equal(result.total, expected.length);
    assert.equal(result.page, 1);
    assert.equal(result.pageCount, 1);
  }
  const channel = await comparePage(
    `/channel/${hidden.id}`,
    `channelId=${hidden.id}&tag=ready`,
    user,
    `channel-card-pager-${hidden.id}`,
  );
  assert.deepEqual(uids(channel.cards), [manual.uid]);
  assert.deepEqual(uids((await comparePage('/feed/topic', 'tag=topic')).cards), [audio.uid]);

  const since = `/api/since?t=${Date.parse('2026-08-15')}`;
  for (const [query, expected] of [
    ['', [manual.uid]],
    ['&tag=topic', [manual.uid]],
    ['&tag=manual', [manual.uid]],
    ['&tag=ready', [audio.uid]],
    [`&tag=ready&channelId=${visible.id}`, []],
  ]) {
    const rows = await h.readJson(await h.noOrigin(since + query, user), 200);
    assert.deepEqual(uids(rows), expected);
    assert.ok(rows.every((row) => !('youtubeId' in row || 'chapters' in row)));
  }
  const player = h.parseBaked(await h.readHtml(await h.noOrigin(`/a/${audio.uid}`, user)));
  assert.deepEqual(player[`player-audio-${audio.uid}`].chapters, chapters);
  const admin = h.parseBaked(await h.readHtml(await h.noOrigin('/admin', user)))['admin-page'];
  assert.equal(admin.statusSummary.find((row) => row.status === 'ready').audioCount, 1);
  assert.deepEqual(
    admin.downloadedVideos.map((row) => row.youtubeId),
    [audio.youtubeId],
  );
  assert.deepEqual(
    admin.problemRows.map((row) => row.youtubeId),
    [short.youtubeId],
  );
});

test('feed cards filter guest data and honor channel, tag, page, and pagination metadata', async () => {
  const publicChannel = h.seedChannel({ name: 'public-feed', guestVisible: true });
  const privateChannel = h.seedChannel({ name: 'private-feed' });
  h.seedTag(publicChannel.id, 'topic');
  h.seedTag(privateChannel.id, 'topic');
  const publicUids = [];
  for (let index = 0; index < 43; index++) {
    const video = h.seedVideo({
      channelId: publicChannel.id,
      uid: `publicuid${String(index).padStart(8, '0')}`,
      youtubeId: `pub${String(index).padStart(8, '0')}`,
      title: `Public ${index}`,
      date: `2026-08-${String((index % 28) + 1).padStart(2, '0')}`,
    });
    publicUids.push(video.uid);
  }
  const privateVideo = h.seedVideo({
    channelId: privateChannel.id,
    uid: 'privateuid0000001',
    youtubeId: 'private00001',
    title: 'Private card',
  });
  const user = h.seedUser({ login: 'feed-user' });
  const session = h.sessionCookie(user);
  const before = h.mutableDatabaseSnapshot();

  const guestPage = await comparePage('/feed/topic?page=999', 'tag=topic&page=999');
  assert.equal(guestPage.ok, true);
  assert.equal(guestPage.page, 2);
  assert.equal(guestPage.pageSize, 42);
  assert.equal(guestPage.pageCount, 2);
  assert.equal(guestPage.total, 43);
  assert.equal(guestPage.cards.length, 1);
  assert.ok(publicUids.includes(guestPage.cards[0].uid));
  assert.equal('youtubeId' in guestPage.cards[0], false);

  const authenticatedPage = await comparePage('/feed/topic?page=2', 'tag=topic&page=2', {
    cookie: session.header,
  });
  assert.equal(authenticatedPage.page, 2);
  assert.equal(authenticatedPage.pageCount, 2);
  assert.equal(authenticatedPage.total, 44);
  assert.equal(authenticatedPage.cards.length, 2);
  const authenticatedFirstPage = await comparePage('/feed/topic', 'tag=topic&page=1', {
    cookie: session.header,
  });
  assert.ok(
    [...authenticatedFirstPage.cards, ...authenticatedPage.cards].some(
      (card) => card.uid === privateVideo.uid,
    ),
  );

  const publicChannelPage = await h.readJson(
    await h.noOrigin(`/api/feed/cards?channelId=${publicChannel.id}&tag=missing&page=2`),
    200,
  );
  assert.equal(publicChannelPage.total, 43);
  assert.equal(publicChannelPage.page, 2);
  assert.equal(publicChannelPage.cards.length, 1);

  const privateChannelPage = await h.readJson(
    await h.noOrigin(`/api/feed/cards?channelId=${privateChannel.id}`),
    200,
  );
  assert.deepEqual(privateChannelPage.cards, []);
  assert.equal(privateChannelPage.total, 0);
  assert.equal(privateChannelPage.page, 1);
  assert.equal(privateChannelPage.pageCount, 1);

  const restrictedGuestTag = await h.readJson(
    await h.noOrigin('/api/feed/cards?tag=manual&page=1'),
    200,
  );
  assert.equal(restrictedGuestTag.total, 43);
  assert.equal(restrictedGuestTag.cards.length, 42);
  assert.deepEqual(h.mutableDatabaseSnapshot(), before);
});
