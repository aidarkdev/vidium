import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createHttpHarness } from './http-test-helpers.mjs';

const h = await createHttpHarness('authorization-admin');

test.beforeEach(() => h.cleanDatabase());
test.after(async () => h.close());

const ADMIN_APIS = [
  '/api/admin/cinema/video',
  '/api/admin/cinema/video/delete',
  '/api/channel',
  '/api/video',
  '/api/channel/display-name',
  '/api/channel/tags',
  '/api/channel/auto-download',
  '/api/channel/guest-visible',
  '/api/channel/rss-enabled',
  '/api/channel/live-enabled',
  '/api/admin/live/settings',
  '/api/admin/shorts-cleaner',
  '/api/admin/worker-limits',
  '/api/channel/reorder',
  '/api/tag/reorder',
  '/api/tag/delete',
  '/api/admin/video/files/delete',
  '/api/admin/video/delete',
  '/api/admin/job/delete',
  '/api/admin/video/status/reset',
  '/api/admin/user/role',
];

test('JSON POST routes reject malformed and non-object bodies before writes', async () => {
  const cookie = h.sessionCookie(h.seedUser({ role: 'admin' })).header;
  const paths = [
    '/api/download',
    '/api/play',
    '/api/sidebar/mode',
    '/api/feed/politics',
    ...ADMIN_APIS,
  ];
  const changes = h.db.prepare('SELECT total_changes() AS count');
  const before = changes.get();
  for (const path of paths) {
    for (const body of ['', '{', 'null', '[]', '42', '"text"', 'false']) {
      const response = await h.sameOrigin(path, { method: 'POST', cookie, body });
      const error = body === '' || body === '{' ? 'invalid json' : 'invalid request';
      assert.deepEqual(await h.readJson(response, 400), { error }, `${path}: ${body}`);
    }
    assert.deepEqual(changes.get(), before, `${path} wrote to SQLite`);
  }
});

test('wrong field types cannot enqueue work, record plays or change preferences', async () => {
  const cookie = h.sessionCookie(h.seedUser({ role: 'admin' })).header;
  const { uid } = h.seedVideo({ channelId: h.seedChannel().id });
  const url = 'https://www.youtube.com/@example';
  const before = h.mutableDatabaseSnapshot();
  for (const [path, json] of [
    ['/api/channel', { url, tags: [] }],
    ['/api/channel', { url, displayName: 1 }],
    ['/api/channel', { url: [url] }],
    ['/api/download', { uid, type: ['video'] }],
    ['/api/play', { uid, kind: ['audio'] }],
    ['/api/sidebar/mode', { mode: ['tags'] }],
  ]) {
    await h.readJson(await h.sameOrigin(path, { method: 'POST', cookie, json }), 400);
    assert.deepEqual(h.mutableDatabaseSnapshot(), before, path);
  }
});

test('sidebar authorization and Origin precede JSON parsing and the 8 KiB limit still applies', async () => {
  const cookie = h.sessionCookie(h.seedUser()).header;
  const path = '/api/sidebar/mode';
  const method = 'POST';
  await h.readJson(await h.sameOrigin(path, { method, body: '{' }), 401);
  await h.readJson(await h.hostileOrigin(path, { method, cookie, body: '{' }), 403);
  const body = '{"mode":"tags","extra":true}'.padEnd(8192);
  await h.readJson(await h.sameOrigin(path, { method, cookie, body }), 200);
  const before = h.mutableDatabaseSnapshot();
  await assert.rejects(h.sameOrigin(path, { method, cookie, body: `${body} ` }), (error) =>
    ['UND_ERR_SOCKET', 'ECONNRESET'].includes(error.cause?.code),
  );
  assert.deepEqual(h.mutableDatabaseSnapshot(), before);
});

test('every admin API enforces guest, user, Origin, and admin validation boundaries', async () => {
  const user = h.seedUser({ login: 'matrix-user' });
  const admin = h.seedUser({ login: 'matrix-admin', role: 'admin' });
  const userSession = h.sessionCookie(user);
  const adminSession = h.sessionCookie(admin);

  for (const path of ADMIN_APIS) {
    const beforeGuest = h.mutableDatabaseSnapshot();
    assert.deepEqual(
      await h.readJson(await h.sameOrigin(path, { method: 'POST', json: {} }), 401),
      { error: 'unauthorized' },
      `${path}: guest`,
    );
    assert.deepEqual(h.mutableDatabaseSnapshot(), beforeGuest, `${path}: guest mutated DB`);

    const beforeUser = h.mutableDatabaseSnapshot();
    assert.deepEqual(
      await h.readJson(
        await h.sameOrigin(path, { method: 'POST', cookie: userSession.header, json: {} }),
        403,
      ),
      { error: 'forbidden' },
      `${path}: user`,
    );
    assert.deepEqual(h.mutableDatabaseSnapshot(), beforeUser, `${path}: user mutated DB`);

    const beforeHostile = h.mutableDatabaseSnapshot();
    assert.deepEqual(
      await h.readJson(
        await h.hostileOrigin(path, {
          method: 'POST',
          cookie: adminSession.header,
          json: {},
        }),
        403,
      ),
      { error: 'forbidden' },
      `${path}: hostile Origin`,
    );
    assert.deepEqual(
      h.mutableDatabaseSnapshot(),
      beforeHostile,
      `${path}: hostile Origin mutated DB`,
    );

    const beforeValidation = h.mutableDatabaseSnapshot();
    const validation = await h.sameOrigin(path, {
      method: 'POST',
      cookie: adminSession.header,
      json: {},
    });
    const validationBody = await h.readJson(validation, 400);
    assert.equal(typeof validationBody.error, 'string', `${path}: admin did not reach validation`);
    assert.deepEqual(
      h.mutableDatabaseSnapshot(),
      beforeValidation,
      `${path}: invalid admin request mutated DB`,
    );
  }
});

test('worker limits are admin only, strict, atomic, and separate from processing counts', async () => {
  const path = '/api/admin/worker-limits';
  const user = h.sessionCookie(h.seedUser({ login: 'limits-user' })).header;
  const cookie = h.sessionCookie(h.seedUser({ login: 'limits-admin', role: 'admin' })).header;
  await h.readJson(await h.noOrigin(path), 401);
  await h.readJson(await h.noOrigin(path, { cookie: user }), 403);
  const get = async () => h.readJson(await h.noOrigin(path, { cookie }), 200);
  const post = async (json, code) =>
    h.readJson(await h.sameOrigin(path, { method: 'POST', cookie, json }), code);
  assert.deepEqual((await get()).limits, { media_slots: 1, thumbnail_slots: 1, ytdlp_limit: 2 });
  h.db.exec(`INSERT INTO jobs(type,status) VALUES ('download_video','processing'),
    ('download_audio','processing'),('fetch_metadata','processing'),('download_thumbnail','pending')`);
  const limits = { media_slots: 0, thumbnail_slots: 3, ytdlp_limit: 4 };
  assert.deepEqual(await post(limits, 200), {
    ok: true,
    limits,
    processing: { catalog: 1, media: 2, thumbnail: 0 },
  });
  const baked = h.parseBaked(await h.readHtml(await h.noOrigin('/admin', { cookie })));
  assert.deepEqual(baked['admin-worker'].workerStatus, {
    limits,
    processing: { catalog: 1, media: 2, thumbnail: 0 },
  });
  for (const invalid of [
    null,
    [],
    { media_slots: 1 },
    { ...limits, extra: 1 },
    ...['media_slots', 'thumbnail_slots', 'ytdlp_limit'].flatMap((key) =>
      [null, '1', true, 1.5, key === 'ytdlp_limit' ? 0 : -1, key === 'ytdlp_limit' ? 5 : 4].map(
        (value) => ({ ...limits, [key]: value }),
      ),
    ),
  ]) {
    await post(invalid, 400);
    assert.deepEqual((await get()).limits, limits);
  }
  await post({ media_slots: 3, thumbnail_slots: 0, ytdlp_limit: 1 }, 200);
});

test('live settings validate exact fields, preserve other settings and invalidate only the disabled stream', async () => {
  const admin = h.seedUser({ role: 'admin' });
  const cookie = h.sessionCookie(admin, { lang: 'en' }).header;
  const page = async (header = cookie) =>
    h.parseBaked(await h.readHtml(await h.noOrigin('/admin', { cookie: header })))['admin-page'];
  const post = async (path, json, status = 200) =>
    h.readJson(await h.sameOrigin(path, { method: 'POST', cookie, json }), status);
  const toggle = '/api/channel/live-enabled';
  const settings = '/api/admin/live/settings';
  const channelId = h.seedChannel({ guestVisible: true, rssEnabled: false }).id;
  const channel = () => ({ ...h.db.prepare('SELECT * FROM channels WHERE id = ?').get(channelId) });
  const before = channel();
  assert.equal(before.live_enabled, 0);
  for (const json of [
    { channelId: 1, enabled: true },
    { channelId: String(channelId), enabled: true },
    { channelId: 2.5, enabled: true },
    { channelId, enabled: 1 },
    { channelId, enabled: true, extra: false },
  ])
    await post(toggle, json, 400);
  await post(toggle, { channelId: 999, enabled: true }, 404);
  for (const maxHeight of [null, 720, '480', true, [360]]) await post(settings, { maxHeight }, 400);
  await post(settings, { maxHeight: 480, extra: true }, 400);
  assert.deepEqual(channel(), before);
  assert.equal((await page()).maxHeight, 360);
  await post(toggle, { channelId, enabled: true });
  assert.deepEqual(channel(), { ...before, live_enabled: 1 });
  h.db
    .prepare(
      `INSERT INTO channel_live_status(channel_id,status,check_started_at) VALUES (?,'live',1)`,
    )
    .run(channelId);
  h.db
    .prepare(`UPDATE live_state SET channel_id=?, status='live', generation=9, actual_height=240,
    page_active_at=10, player_active_at=11, worker_fresh_until=?`)
    .run(channelId, Date.now() + 60000);
  await post(settings, { maxHeight: 480 });
  await post(toggle, { channelId: h.seedChannel({ name: 'other' }).id, enabled: false });
  const state = await page();
  assert.equal(state.channels.find((item) => item.id === channelId).liveEnabled, true);
  assert.equal(state.maxHeight, 480);
  assert.equal(state.actualHeight, 240);
  assert.equal(state.cols.live, 'Live');
  h.db.exec('UPDATE live_state SET worker_fresh_until=1');
  const ru = await page(h.sessionCookie(admin, { lang: 'ru' }).header);
  assert.equal(ru.cols.live, 'Эфир');
  assert.equal(ru.actualHeight, null);
  await post(toggle, { channelId, enabled: false });
  assert.deepEqual(channel(), before);
  assert.equal(h.db.prepare('SELECT * FROM channel_live_status').get(), undefined);
  assert.deepEqual(
    { ...h.db.prepare('SELECT * FROM live_state').get() },
    {
      id: 1,
      generation: 10,
      status: 'idle',
      channel_id: null,
      title: null,
      actual_height: null,
      page_active_at: 10,
      player_active_at: null,
      worker_fresh_until: null,
    },
  );
});

test('global cleaner switch persists strict admin booleans and is baked in both languages', async () => {
  const admin = h.seedUser({ login: 'shorts-admin', role: 'admin' });
  const en = h.sessionCookie(admin, { lang: 'en' });
  const ru = h.sessionCookie(admin, { lang: 'ru' });
  const setting = () =>
    h.db.prepare('SELECT enabled FROM shorts_cleaner WHERE id = 1').get().enabled;
  assert.equal(setting(), 0);
  for (const enabled of ['true', 1, null, {}, []]) {
    await h.readJson(
      await h.sameOrigin('/api/admin/shorts-cleaner', {
        method: 'POST',
        cookie: en.header,
        json: { enabled },
      }),
      400,
    );
    assert.equal(setting(), 0);
  }
  assert.deepEqual(
    await h.readJson(
      await h.sameOrigin('/api/admin/shorts-cleaner', {
        method: 'POST',
        cookie: en.header,
        json: { enabled: true },
      }),
      200,
    ),
    { ok: true, enabled: true },
  );
  assert.equal(setting(), 1);
  const enBaked = h.parseBaked(await h.readHtml(await h.noOrigin('/admin', { cookie: en.header })));
  const ruBaked = h.parseBaked(await h.readHtml(await h.noOrigin('/admin', { cookie: ru.header })));
  const enState = enBaked['admin-page'];
  const ruState = ruBaked['admin-page'];
  assert.equal(enState.shortsCleanerEnabled, true);
  assert.equal(ruState.shortsCleanerEnabled, true);
  assert.notEqual(enState.shortsCleanerLabel, ruState.shortsCleanerLabel);
  assert.notEqual(
    enBaked['admin-worker'].workerLabels.hint,
    ruBaked['admin-worker'].workerLabels.hint,
  );
  assert.notEqual(enBaked['admin-worker'].errorLabel, ruBaked['admin-worker'].errorLabel);
});

test('admin HTML authorization redirects guests, forbids users, and renders for admins', async () => {
  const user = h.seedUser({ login: 'html-user' });
  const admin = h.seedUser({ login: 'html-admin', role: 'admin' });
  const userSession = h.sessionCookie(user);
  const adminSession = h.sessionCookie(admin);
  const before = h.mutableDatabaseSnapshot();

  await h.readRedirect(await h.noOrigin('/admin'), '/login');
  await h.readText(await h.noOrigin('/admin', { cookie: userSession.header }), 403, 'Forbidden');
  const baked = h.parseBaked(
    await h.readHtml(await h.noOrigin('/admin', { cookie: adminSession.header })),
  );
  const worker = baked['admin-worker'];
  for (const key of ['workerStatus', 'defaultLimits', 'workerBusy', 'workerLabels']) {
    assert.ok(key in worker);
    assert.ok(!(key in baked['admin-page']));
  }
  assert.equal(worker.title, baked['admin-page'].sections.worker);
  assert.equal(worker.workerBusy, false);
  assert.deepEqual(worker.workerStatus.limits, worker.defaultLimits);
  assert.equal(baked['nav-controls'].isAdmin, true);
  assert.deepEqual(h.mutableDatabaseSnapshot(), before);
});

function channelRequest() {
  const cookie = h.sessionCookie(h.seedUser({ role: 'admin' })).header;
  return async (url, status = 200) =>
    h.readJson(
      await h.sameOrigin('/api/channel', { method: 'POST', cookie, json: { url } }),
      status,
    );
}

for (const [input, name, streams] of [
  ['https://www.youtube.com/@example/videos', 'example'],
  ['http://youtube.com/@example/videos/', 'example'],
  ['https://www.youtube.com/@Канал', 'Канал'],
  [`http://youtube.com/@${encodeURIComponent('Канал')}/`, 'Канал'],
  ['https://www.youtube.com/@example/streams', 'example', true],
  [`http://youtube.com/@${encodeURIComponent('Канал')}/streams/`, 'Канал', true],
  ['https://youtube.com/@example/shorts/', 'example'],
  ['https://www.youtube.com/@example/playlists', 'example'],
  ['https://youtube.com/@example/featured/', 'example'],
]) {
  test(`initial crawl for ${input}`, async () => {
    const { crawlChannel } = await import('../../src/infrastructure/ytdlp.ts');
    const add = channelRequest();
    const root = `https://www.youtube.com/@${name}`;
    const response = await add(input);
    const { channelId } = response;
    assert.deepEqual(response, { ok: true, status: 'added', channelId });
    assert.equal(h.db.prepare('SELECT url FROM channels WHERE id = ?').get(channelId).url, root);

    const jobs = h.db.prepare('SELECT type, status, payload FROM jobs ORDER BY id').all();
    const targets = streams ? [root, `${root}/streams`] : [root];
    assert.equal(jobs.length, targets.length);
    const log = join(h.mediaDirectory, 'crawl-urls');
    await writeFile(log, '');
    for (const [index, job] of jobs.entries()) {
      assert.equal(job.type, 'crawl_channel');
      assert.equal(job.status, 'pending');
      const payload = JSON.parse(job.payload);
      assert.deepEqual(payload, { channelId, url: targets[index] });
      await crawlChannel(payload.url, 1, 1);
    }
    assert.deepEqual(
      (await readFile(log, 'utf8')).trimEnd().split('\n'),
      streams ? [`${root}/videos`, `${root}/streams`] : [`${root}/videos`],
    );
  });
}

test('adding an existing channel in another form leaves its queue intact', async () => {
  const add = channelRequest();
  assert.equal((await add('https://www.youtube.com/@Канал')).status, 'added');
  const before = h.mutableDatabaseSnapshot();
  for (const tab of ['', '/streams', '/videos', '/shorts', '/playlists', '/featured']) {
    const url = `http://youtube.com/@${encodeURIComponent('Канал')}${tab}/`;
    assert.deepEqual(await add(url), { ok: true, status: 'exists' });
    assert.deepEqual(h.mutableDatabaseSnapshot(), before);
  }
});

test('invalid channel URLs are rejected before creating channels or jobs', async () => {
  const add = channelRequest();
  const before = h.mutableDatabaseSnapshot();
  for (const url of [
    'https://youtube.com.example.org/@example',
    'https://youtube.com/@',
    'https://youtube.com/@example/unknown',
    ...['%', '%ZZ', '%D0', '%2F', '%3F', '%23'].map((suffix) => `https://youtube.com/@a${suffix}`),
  ]) {
    assert.deepEqual(await add(url, 400), {
      error: 'invalid channel URL — use https://www.youtube.com/@name',
    });
    assert.deepEqual(h.mutableDatabaseSnapshot(), before, url);
  }
});

test('admin creates a channel and mutates its display, tags, download, guest, and RSS flags', async () => {
  const admin = h.seedUser({ login: 'channel-admin', role: 'admin' });
  const session = h.sessionCookie(admin);

  const added = await h.readJson(
    await h.sameOrigin('/api/channel', {
      method: 'POST',
      cookie: session.header,
      json: {
        url: 'https://www.youtube.com/@integration-channel',
        displayName: 'Initial name',
        tags: 'News,tech,news',
      },
    }),
    200,
  );
  assert.equal(added.ok, true);
  assert.equal(added.status, 'added');
  const channelId = added.channelId;
  assert.deepEqual(
    {
      ...h.db
        .prepare(`
          SELECT name, url, display_name, auto_download_video, auto_download_audio,
                 guest_visible, rss_enabled
          FROM channels WHERE id = ?
        `)
        .get(channelId),
    },
    {
      name: 'integration-channel',
      url: 'https://www.youtube.com/@integration-channel',
      display_name: 'Initial name',
      auto_download_video: 0,
      auto_download_audio: 0,
      guest_visible: 0,
      rss_enabled: 1,
    },
  );
  assert.deepEqual(
    h.db
      .prepare('SELECT tag FROM channel_tags WHERE channel_id = ? ORDER BY tag')
      .all(channelId)
      .map((row) => row.tag),
    ['news', 'tech'],
  );
  assert.deepEqual(
    h.db
      .prepare('SELECT type, payload, status FROM jobs')
      .all()
      .map((row) => ({ ...row })),
    [
      {
        type: 'crawl_channel',
        payload: JSON.stringify({ channelId, url: 'https://www.youtube.com/@integration-channel' }),
        status: 'pending',
      },
    ],
  );

  const mutations = [
    ['/api/channel/display-name', { channelId, displayName: 'Renamed channel' }],
    ['/api/channel/tags', { channelId, tags: 'science,video' }],
    ['/api/channel/auto-download', { channelId, type: 'video', enabled: true }],
    ['/api/channel/auto-download', { channelId, type: 'audio', enabled: true }],
    ['/api/channel/guest-visible', { channelId, enabled: true }],
    ['/api/channel/rss-enabled', { channelId, enabled: false }],
  ];
  for (const [path, json] of mutations) {
    const body = await h.readJson(
      await h.sameOrigin(path, { method: 'POST', cookie: session.header, json }),
      200,
    );
    assert.equal(body.ok, true);
    assert.equal(body.saved, true);
  }

  assert.deepEqual(
    {
      ...h.db
        .prepare(`
          SELECT display_name, auto_download_video, auto_download_audio,
                 guest_visible, rss_enabled
          FROM channels WHERE id = ?
        `)
        .get(channelId),
    },
    {
      display_name: 'Renamed channel',
      auto_download_video: 1,
      auto_download_audio: 1,
      guest_visible: 1,
      rss_enabled: 0,
    },
  );
  assert.deepEqual(
    h.db
      .prepare('SELECT tag FROM channel_tags WHERE channel_id = ? ORDER BY tag')
      .all(channelId)
      .map((row) => row.tag),
    ['science', 'video'],
  );
});

test('Unicode tags added with a channel stay valid for reorder and deletion', async () => {
  const cookie = h.sessionCookie(h.seedUser({ role: 'admin' })).header;
  const post = async (path, json) =>
    h.readJson(await h.sameOrigin(path, { method: 'POST', cookie, json }), 200);

  await post('/api/channel', {
    url: 'https://www.youtube.com/@cities',
    tags: 'Ankara,İstanbul,istanbul',
  });
  const tags = h.db.prepare('SELECT tag FROM channel_tags ORDER BY tag').all();
  assert.deepEqual(
    tags.map((row) => row.tag),
    ['ankara', 'istanbul'],
  );
  const { tag } = tags[1];
  assert.deepEqual(await post('/api/tag/reorder', { tag, direction: 'up' }), {
    ok: true,
    moved: true,
  });
  assert.deepEqual(await post('/api/tag/delete', { tag }), { ok: true, deleted: true, tag });
});

test('admin reorders channels and tags and deleting a tag cascades assignments', async () => {
  const admin = h.seedUser({ login: 'order-admin', role: 'admin' });
  const session = h.sessionCookie(admin);
  const alpha = h.seedChannel({ name: 'alpha' });
  const beta = h.seedChannel({ name: 'beta' });
  h.seedTag(alpha.id, 'alpha-tag');
  h.seedTag(alpha.id, 'beta-tag');
  h.seedTag(beta.id, 'beta-tag');

  assert.deepEqual(
    await h.readJson(
      await h.sameOrigin('/api/channel/reorder', {
        method: 'POST',
        cookie: session.header,
        json: { channelId: beta.id, direction: 'up' },
      }),
      200,
    ),
    { ok: true, moved: true },
  );
  assert.deepEqual(
    h.db
      .prepare('SELECT name, sort_order FROM channels WHERE id != 1 ORDER BY sort_order')
      .all()
      .map((row) => ({ ...row })),
    [
      { name: 'beta', sort_order: 10 },
      { name: 'alpha', sort_order: 20 },
    ],
  );

  assert.deepEqual(
    await h.readJson(
      await h.sameOrigin('/api/tag/reorder', {
        method: 'POST',
        cookie: session.header,
        json: { tag: 'beta-tag', direction: 'up' },
      }),
      200,
    ),
    { ok: true, moved: true },
  );
  assert.deepEqual(
    h.db
      .prepare('SELECT tag, sort_order FROM tags ORDER BY sort_order')
      .all()
      .map((row) => ({ ...row })),
    [
      { tag: 'beta-tag', sort_order: 10 },
      { tag: 'alpha-tag', sort_order: 20 },
    ],
  );

  assert.deepEqual(
    await h.readJson(
      await h.sameOrigin('/api/tag/delete', {
        method: 'POST',
        cookie: session.header,
        json: { tag: 'beta-tag' },
      }),
      200,
    ),
    { ok: true, deleted: true, tag: 'beta-tag' },
  );
  assert.equal(
    h.db.prepare("SELECT COUNT(*) AS count FROM tags WHERE tag = 'beta-tag'").get().count,
    0,
  );
  assert.equal(
    h.db.prepare("SELECT COUNT(*) AS count FROM channel_tags WHERE tag = 'beta-tag'").get().count,
    0,
  );
});

test('add-video validates URLs and only the worker runs yt-dlp and retries failures', async () => {
  const admin = h.seedUser({ login: 'video-admin', role: 'admin' });
  const session = h.sessionCookie(admin);
  const { createWorkerRuntime } = await import('../../src/worker.ts');
  const worker = createWorkerRuntime();
  const status = (id) => h.noOrigin(`/api/admin/video/job/${id}`, { cookie: session.header });

  assert.deepEqual(
    await h.readJson(
      await h.sameOrigin('/api/video', {
        method: 'POST',
        cookie: session.header,
        json: { url: 'https://example.com/not-youtube' },
      }),
      400,
    ),
    { error: 'invalid YouTube video URL' },
  );
  assert.equal(h.db.prepare('SELECT COUNT(*) AS count FROM videos').get().count, 0);

  const submitFailure = async () =>
    h.readJson(
      await h.sameOrigin('/api/video', {
        method: 'POST',
        cookie: session.header,
        json: { url: 'https://www.youtube.com/watch?v=failmeta001' },
      }),
      202,
    );
  const failed = await submitFailure();
  for (let attempt = 1; attempt <= 3; attempt++) {
    await worker.runNextJob('catalog');
    assert.deepEqual(
      await h.readJson(await status(failed.jobId), 200),
      attempt < 3
        ? { ok: true, status: 'pending' }
        : { ok: true, status: 'failed', error: 'metadata_failed' },
    );
  }
  assert.equal(h.db.prepare('SELECT attempts FROM jobs').get().attempts, 3);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS count FROM videos').get().count, 0);
  const retry = await submitFailure();
  assert.notEqual(retry.jobId, failed.jobId);
  await h.readJson(
    await h.sameOrigin('/api/admin/job/delete', {
      method: 'POST',
      cookie: session.header,
      json: { jobId: retry.jobId },
    }),
    200,
  );
  await h.readJson(await status(retry.jobId), 404);

  const success = await h.readJson(
    await h.sameOrigin('/api/video', {
      method: 'POST',
      cookie: session.header,
      json: { url: 'https://youtu.be/goodmeta001?t=2' },
    }),
    202,
  );
  assert.deepEqual(success, { ok: true, status: 'queued', youtubeId: 'goodmeta001', jobId: 3 });
  assert.equal(h.db.prepare('SELECT COUNT(*) AS count FROM videos').get().count, 0);
  await worker.runNextJob('catalog');
  assert.deepEqual(await h.readJson(await status(success.jobId), 200), {
    ok: true,
    status: 'done',
    result: 'added',
  });
  const video = h.db
    .prepare(`
      SELECT channel_id, youtube_id, title, date, duration, source_type,
             video_status, audio_status
      FROM videos
    `)
    .get();
  assert.deepEqual(
    { ...video },
    {
      channel_id: 1,
      youtube_id: 'goodmeta001',
      title: 'Fake metadata title',
      date: '2026-08-15',
      duration: 321,
      source_type: 'manual',
      video_status: 'none',
      audio_status: 'none',
    },
  );
  assert.deepEqual(
    { ...h.db.prepare("SELECT type, payload, status FROM jobs WHERE status='pending'").get() },
    {
      type: 'download_thumbnail',
      payload: '{"youtubeId":"goodmeta001"}',
      status: 'pending',
    },
  );
});

test('admin clears ready for both deleted and already missing media, reporting actual unlinks', async () => {
  const admin = h.seedUser({ login: 'files-admin', role: 'admin' });
  const session = h.sessionCookie(admin);
  const channel = h.seedChannel({ name: 'files-channel' });
  const video = h.seedVideo({
    channelId: channel.id,
    youtubeId: 'filesvid001',
    videoStatus: 'ready',
    audioStatus: 'ready',
  });
  const videoPath = join(h.mediaDirectory, 'videos', `${video.youtubeId}.mp4`);
  const audioPath = join(h.mediaDirectory, 'audio', `${video.youtubeId}.m4a`);
  await mkdir(join(h.mediaDirectory, 'videos'), { recursive: true });
  await writeFile(videoPath, 'video');
  assert.equal(await h.fileExists(videoPath), true);
  assert.equal(await h.fileExists(audioPath), false);

  assert.deepEqual(
    await h.readJson(
      await h.sameOrigin('/api/admin/video/files/delete', {
        method: 'POST',
        cookie: session.header,
        json: { youtubeId: video.youtubeId },
      }),
      200,
    ),
    { ok: true, videoDeleted: true, audioDeleted: false },
  );
  assert.equal(await h.fileExists(videoPath), false);
  assert.deepEqual(
    { ...h.db.prepare('SELECT video_status, audio_status FROM videos').get() },
    { video_status: 'none', audio_status: 'none' },
  );
});

test('missing files clear only ready statuses without a matching active job', async () => {
  const cookie = h.sessionCookie(h.seedUser({ role: 'admin' })).header;
  const { youtubeId } = h.seedVideo({
    channelId: 1,
    youtubeId: 'missing0001',
    videoStatus: 'ready',
    audioStatus: 'ready',
  });
  h.seedJob({ youtubeId, type: 'download_audio' });
  const remove = async () => {
    const response = await h.sameOrigin('/api/admin/video/files/delete', {
      method: 'POST',
      cookie,
      json: { youtubeId },
    });
    assert.deepEqual(await h.readJson(response, 200), {
      ok: true,
      videoDeleted: false,
      audioDeleted: false,
    });
  };
  await remove();
  const statuses = () => ({
    ...h.db.prepare('SELECT video_status, audio_status FROM videos').get(),
  });
  assert.deepEqual(statuses(), { video_status: 'none', audio_status: 'ready' });
  h.db.exec("UPDATE videos SET video_status = 'expired'");
  await remove();
  assert.deepEqual(statuses(), { video_status: 'expired', audio_status: 'ready' });
});

test('admin deletes a video, its jobs and files', async () => {
  const admin = h.seedUser({ login: 'delete-admin', role: 'admin' });
  const session = h.sessionCookie(admin);
  const channel = h.seedChannel({ name: 'delete-channel' });
  const video = h.seedVideo({ channelId: channel.id, youtubeId: 'deletevid01' });
  h.seedJob({ youtubeId: video.youtubeId, type: 'download_video' });
  h.seedJob({ youtubeId: video.youtubeId, type: 'download_audio' });
  const videoPath = join(h.mediaDirectory, 'videos', `${video.youtubeId}.mp4`);
  const audioPath = join(h.mediaDirectory, 'audio', `${video.youtubeId}.m4a`);
  await writeFile(videoPath, 'video');
  await writeFile(audioPath, 'audio');
  const thumbnail = join(h.mediaDirectory, 'thumbs', `${video.youtubeId}.jpg`);
  const neighbor = join(h.mediaDirectory, 'videos', 'deletevid02.mp4');
  await writeFile(thumbnail, 'thumbnail');
  await writeFile(neighbor, 'neighbor');

  assert.deepEqual(
    await h.readJson(
      await h.sameOrigin('/api/admin/video/delete', {
        method: 'POST',
        cookie: session.header,
        json: { youtubeId: video.youtubeId },
      }),
      200,
    ),
    {
      ok: true,
      videoDeleted: true,
      audioDeleted: true,
      videoRemoved: true,
      jobsRemoved: 2,
    },
  );
  assert.equal(await h.fileExists(videoPath), false);
  assert.equal(await h.fileExists(audioPath), false);
  assert.equal(await readFile(thumbnail, 'utf8'), 'thumbnail');
  assert.equal(await readFile(neighbor, 'utf8'), 'neighbor');
  assert.equal(h.db.prepare('SELECT COUNT(*) AS count FROM videos').get().count, 0);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS count FROM jobs').get().count, 0);
});

test('processing jobs reject direct and related destructive requests before changing files or rows', async () => {
  const cookie = h.sessionCookie(h.seedUser({ role: 'admin' })).header;
  const channel = h.seedChannel({ name: 'busy' });
  const conflict = async (path, json) => {
    const response = await h.sameOrigin(`/api/admin/${path}`, { method: 'POST', cookie, json });
    assert.deepEqual(await h.readJson(response, 409), { error: 'job_processing' });
  };
  for (const type of [
    'download_video',
    'download_audio',
    'download_thumbnail',
    'fetch_metadata',
    'crawl_channel',
  ]) {
    const { youtubeId } = h.seedVideo({
      channelId: channel.id,
      videoStatus: 'ready',
      audioStatus: 'downloading',
    });
    const job = h.seedJob({
      type,
      youtubeId: type === 'crawl_channel' ? undefined : youtubeId,
      status: 'processing',
    });
    h.seedJob({ youtubeId, type: 'download_audio' });
    const video = join(h.mediaDirectory, 'videos', `${youtubeId}.mp4`);
    const audio = join(h.mediaDirectory, 'audio', `${youtubeId}.m4a`);
    await writeFile(video, 'video');
    await writeFile(audio, 'audio');
    const before = h.mutableDatabaseSnapshot();
    await conflict('job/delete', { jobId: job.id });
    if (type !== 'crawl_channel') await conflict('video/delete', { youtubeId });
    if (type === 'download_audio' || type === 'download_video') {
      await conflict('video/files/delete', { youtubeId });
      await conflict('video/status/reset', { youtubeId });
    }
    const after = h.mutableDatabaseSnapshot();
    assert.deepEqual(after.jobs, before.jobs);
    assert.deepEqual(after.videos, before.videos);
    assert.equal(await readFile(video, 'utf8'), 'video');
    assert.equal(await readFile(audio, 'utf8'), 'audio');
  }
});

test('file deletion preserves pending media and ignores unrelated thumbnail processing', async () => {
  const cookie = h.sessionCookie(h.seedUser({ role: 'admin' })).header;
  const { youtubeId } = h.seedVideo({ channelId: 1, videoStatus: 'queued', audioStatus: 'ready' });
  h.seedJob({ youtubeId });
  h.seedJob({ youtubeId, type: 'download_thumbnail', status: 'processing' });
  await writeFile(join(h.mediaDirectory, 'videos', `${youtubeId}.mp4`), 'partial');
  await writeFile(join(h.mediaDirectory, 'audio', `${youtubeId}.m4a`), 'ready');
  const response = await h.sameOrigin('/api/admin/video/files/delete', {
    method: 'POST',
    cookie,
    json: { youtubeId },
  });
  assert.deepEqual(await h.readJson(response, 200), {
    ok: true,
    videoDeleted: true,
    audioDeleted: true,
  });
  assert.deepEqual(
    { ...h.db.prepare('SELECT video_status,audio_status FROM videos').get() },
    { video_status: 'queued', audio_status: 'none' },
  );
  assert.equal(h.db.prepare('SELECT count(*) AS n FROM jobs').get().n, 2);
});

test('partial file deletion reports failure and retains the video for retry', async () => {
  const cookie = h.sessionCookie(h.seedUser({ role: 'admin' })).header;
  const { youtubeId } = h.seedVideo({
    channelId: 1,
    youtubeId: 'partial0001',
    videoStatus: 'ready',
    audioStatus: 'ready',
  });
  await writeFile(join(h.mediaDirectory, 'videos', `${youtubeId}.mp4`), 'video');
  await mkdir(join(h.mediaDirectory, 'audio', `${youtubeId}.m4a`));
  const response = await h.sameOrigin('/api/admin/video/delete', {
    method: 'POST',
    cookie,
    json: { youtubeId },
  });
  assert.deepEqual(await h.readJson(response, 500), { error: 'file deletion failed' });
  assert.deepEqual(
    { ...h.db.prepare('SELECT video_status,audio_status FROM videos').get() },
    { video_status: 'none', audio_status: 'ready' },
  );
});

test('deleting a job resets its media status and explicit reset removes download jobs', async () => {
  const admin = h.seedUser({ login: 'reset-admin', role: 'admin' });
  const session = h.sessionCookie(admin);
  const channel = h.seedChannel({ name: 'reset-channel' });
  const first = h.seedVideo({ channelId: channel.id, videoStatus: 'queued' });
  const firstJob = h.seedJob({ youtubeId: first.youtubeId, type: 'download_video' });

  assert.deepEqual(
    await h.readJson(
      await h.sameOrigin('/api/admin/job/delete', {
        method: 'POST',
        cookie: session.header,
        json: { jobId: firstJob.id },
      }),
      200,
    ),
    {
      ok: true,
      deleted: true,
      resetStatus: { youtubeId: first.youtubeId, statusType: 'video' },
    },
  );
  assert.equal(
    h.db.prepare('SELECT video_status FROM videos WHERE id = ?').get(first.id).video_status,
    'none',
  );
  assert.equal(h.db.prepare('SELECT COUNT(*) AS count FROM jobs').get().count, 0);

  const second = h.seedVideo({
    channelId: channel.id,
    videoStatus: 'downloading',
    audioStatus: 'ready',
  });
  h.seedJob({ youtubeId: second.youtubeId, type: 'download_video' });
  h.seedJob({ youtubeId: second.youtubeId, type: 'download_audio' });
  h.seedJob({ youtubeId: second.youtubeId, type: 'download_thumbnail' });

  assert.deepEqual(
    await h.readJson(
      await h.sameOrigin('/api/admin/video/status/reset', {
        method: 'POST',
        cookie: session.header,
        json: { youtubeId: second.youtubeId },
      }),
      200,
    ),
    {
      ok: true,
      resetStatus: {
        youtubeId: second.youtubeId,
        resetVideo: true,
        resetAudio: false,
      },
      jobsRemoved: 2,
    },
  );
  assert.deepEqual(
    {
      ...h.db.prepare('SELECT video_status, audio_status FROM videos WHERE id = ?').get(second.id),
    },
    { video_status: 'none', audio_status: 'ready' },
  );
  assert.deepEqual(
    h.db
      .prepare('SELECT type FROM jobs')
      .all()
      .map((row) => row.type),
    ['download_thumbnail'],
  );
});

test('admin changes another user role but cannot remove their own admin role', async () => {
  const admin = h.seedUser({ login: 'role-admin', role: 'admin' });
  const user = h.seedUser({ login: 'role-user' });
  const session = h.sessionCookie(admin);

  assert.deepEqual(
    await h.readJson(
      await h.sameOrigin('/api/admin/user/role', {
        method: 'POST',
        cookie: session.header,
        json: { userId: user.id, role: 'admin' },
      }),
      200,
    ),
    { ok: true, saved: true },
  );
  assert.equal(h.db.prepare('SELECT role FROM users WHERE id = ?').get(user.id).role, 'admin');

  assert.deepEqual(
    await h.readJson(
      await h.sameOrigin('/api/admin/user/role', {
        method: 'POST',
        cookie: session.header,
        json: { userId: admin.id, role: 'user' },
      }),
      403,
    ),
    { error: 'cannot change your own admin role' },
  );
  assert.equal(h.db.prepare('SELECT role FROM users WHERE id = ?').get(admin.id).role, 'admin');
});
