import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { createHttpHarness } from './http-test-helpers.mjs';

const h = await createHttpHarness('catalog');
const { createWorkerRuntime } = await import('../../src/worker.ts');
const { ingestVideos } = await import('../../src/catalog/ingestion.ts');
const { runChannelCrawl } = await import('../../src/catalog/crawler.ts');
const { pollRss } = await import('../../src/catalog/rss-reader.ts');
const channels = await import('../../src/catalog/channels.ts');
const videos = await import('../../src/catalog/video-mutations.ts');
const { getVideoByUid } = await import('../../src/catalog/video.ts');
const queue = await import('../../src/queue/repository.ts');
const { enqueue } = queue;

test.beforeEach(() => h.cleanDatabase());
test.after(() => h.close());

test('catalog contracts and manual registration import without configuration or writes', () => {
  const imports = `
    import './add-video.ts';
    import './manual-channel.ts';
    import './chapters.ts';
    import './video-types.ts';
  `;
  execFileSync(
    process.execPath,
    ['--permission', '--allow-fs-read=*', '--input-type=module', '-e', imports],
    { cwd: new URL('../../src/catalog/', import.meta.url), env: {} },
  );
});

test('legacy chapters normalize on read and malformed JSON falls back to an empty list', () => {
  const { uid } = h.seedVideo({
    channelId: 1,
    chapters: [
      { title: ' Intro ', start: '0.5', end: '12.8' },
      { title: 'Collapsed', start: 12.8, end: 12.9 },
      { title: ' ', start: 1, end: 2 },
      { title: 'Invalid', start: 3, end: 2 },
      null,
    ],
  });
  assert.deepEqual(getVideoByUid(uid).chapters, [{ title: 'Intro', start: 0, end: 12 }]);
  h.db.prepare("UPDATE videos SET chapters_json = '{bad' WHERE uid = ?").run(uid);
  assert.deepEqual(getVideoByUid(uid).chapters, []);
});

const dependencies = { ...channels, ...videos, enqueue, crawlInitial: 5 };
function metadataWorker(fetchMeta) {
  return createWorkerRuntime({
    ...dependencies,
    ...queue,
    readLimits: () => ({ media_slots: 1, thumbnail_slots: 1, ytdlp_limit: 2 }),
    canStartYtdlp: () => true,
    setYtdlpLimit() {},
    fetchMeta,
    error() {},
  });
}

function jobs() {
  return h.db
    .prepare('SELECT type, payload FROM jobs ORDER BY id')
    .all()
    .map(({ type, payload }) => [type, JSON.parse(payload).youtubeId]);
}

const rejectTag = "channel_tags WHEN NEW.tag = 'new'";
for (const [failure, target] of [
  ['second crawl', "jobs WHEN json_extract(NEW.payload, '$.url') LIKE '%/streams'"],
  ['first crawl', "jobs WHEN json_extract(NEW.payload, '$.url') NOT LIKE '%/streams'"],
  ['tag link', rejectTag],
]) {
  test(`channel creation rolls back and retries after a failed ${failure}`, async () => {
    const cookie = h.sessionCookie(h.seedUser({ role: 'admin' })).header;
    h.seedTag(h.seedChannel().id, 'shared', 10);
    const root = 'https://www.youtube.com/@retry';
    const url = `${root}/streams`;
    const add = () =>
      h.sameOrigin('/api/channel', {
        method: 'POST',
        cookie,
        json: { url, tags: 'Shared, NEW,shared' },
      });
    const before = h.mutableDatabaseSnapshot();
    h.db.exec(`CREATE TEMP TRIGGER reject_write BEFORE INSERT ON ${target}
      BEGIN SELECT RAISE(ABORT, 'failed channel write'); END`);
    try {
      assert.equal((await add()).status, 500);
      assert.deepEqual(h.mutableDatabaseSnapshot(), before);
    } finally {
      h.db.exec('DROP TRIGGER reject_write');
    }

    const added = await h.readJson(await add(), 200);
    const { channelId } = added;
    assert.deepEqual(added, { ok: true, status: 'added', channelId });
    const after = h.mutableDatabaseSnapshot();
    assert.deepEqual(
      after.tags.map((row) => row.tag),
      ['new', 'shared'],
    );
    assert.deepEqual(
      after.channel_tags.map((row) => [row.channel_id, row.tag]),
      [
        [before.channel_tags[0].channel_id, 'shared'],
        [channelId, 'new'],
        [channelId, 'shared'],
      ],
    );
    assert.deepEqual(
      after.jobs.map((job) => JSON.parse(job.payload)),
      [
        { channelId, url: root },
        { channelId, url },
      ],
    );
    assert.deepEqual(await h.readJson(await add(), 200), { ok: true, status: 'exists' });
    assert.deepEqual(h.mutableDatabaseSnapshot(), after);
  });
}

test('failed tag replacement preserves the original links and labels', () => {
  const { id } = h.seedChannel();
  h.seedTag(id, 'original');
  const before = h.mutableDatabaseSnapshot();
  h.db.exec(`CREATE TEMP TRIGGER reject_tag BEFORE INSERT ON ${rejectTag}
    BEGIN SELECT RAISE(ABORT, 'failed tag link'); END`);
  try {
    assert.throws(() => channels.setChannelTags(id, 'other,new'), /failed tag link/);
    assert.deepEqual(h.mutableDatabaseSnapshot(), before);
  } finally {
    h.db.exec('DROP TRIGGER reject_tag');
  }
});

test('manual, crawler and RSS share registration and only queue newly inserted IDs', async () => {
  const admin = h.seedUser({ role: 'admin' });
  const cookie = h.sessionCookie(admin).header;
  async function postVideo(youtubeId, expected = 200) {
    const response = await h.sameOrigin('/api/video', {
      method: 'POST',
      cookie,
      json: { url: `https://youtu.be/${youtubeId}` },
    });
    return h.readJson(response, expected);
  }

  const channel = h.seedChannel();
  const manual = { youtubeId: 'manual00001', title: 'Manual', date: '2026-01-01' };
  const crawled = { ...manual, youtubeId: 'crawl000001' };
  const rss = { ...manual, youtubeId: 'rss00000001' };
  assert.deepEqual(await postVideo(manual.youtubeId, 202), {
    ok: true,
    status: 'queued',
    jobId: 1,
    youtubeId: manual.youtubeId,
  });
  await metadataWorker(async () => manual).runNextJob('catalog');
  channels.setChannelAutoDownload(channel.id, 'video', true);
  await runChannelCrawl(
    {
      ...dependencies,
      crawlChannel: async () => ({
        channelYoutubeId: 'UC1234567890123456789012',
        entries: [manual, crawled, crawled],
      }),
    },
    { channelId: channel.id, url: channel.url },
  );

  channels.setChannelAutoDownload(channel.id, 'video', false);
  channels.setChannelAutoDownload(channel.id, 'audio', true);
  const reader = {
    ...dependencies,
    fetchFeed: async () => [manual, crawled, rss],
    error: (_, error) => {
      throw error;
    },
  };
  await pollRss(reader, () => false);
  await pollRss(reader, () => false);
  assert.deepEqual(await postVideo(rss.youtubeId), { ok: true, status: 'exists' });
  assert.deepEqual(jobs(), [
    ['fetch_metadata', manual.youtubeId],
    ['download_thumbnail', manual.youtubeId],
    ['download_thumbnail', crawled.youtubeId],
    ['download_video', crawled.youtubeId],
    ['download_thumbnail', rss.youtubeId],
    ['download_audio', rss.youtubeId],
  ]);
  assert.deepEqual(
    h.db
      .prepare('SELECT youtube_id, source_type, video_status, audio_status FROM videos ORDER BY id')
      .all()
      .map((row) => Object.values(row)),
    [
      [manual.youtubeId, 'manual', 'none', 'none'],
      [crawled.youtubeId, 'channel', 'queued', 'none'],
      [rss.youtubeId, 'channel', 'none', 'queued'],
    ],
  );
});

test('a failed download job rolls back the entire batch and allows a clean retry', () => {
  const { id } = h.seedChannel();
  const ids = ['batch000001', 'batch000002'];
  const entries = ids.map((youtubeId) => ({ youtubeId, title: youtubeId, date: '2026-01-01' }));
  const register = () =>
    ingestVideos(dependencies, entries, {
      type: 'channel',
      channelId: id,
      settings: { autoDownloadVideo: true, autoDownloadAudio: true },
    });

  h.db.exec(`
    CREATE TEMP TRIGGER reject_last_job BEFORE INSERT ON jobs
    WHEN NEW.type = 'download_audio' AND json_extract(NEW.payload, '$.youtubeId') = 'batch000002'
    BEGIN SELECT RAISE(ABORT, 'job insert failed'); END;
  `);
  try {
    assert.throws(register, /job insert failed/);
    assert.equal(h.db.isTransaction, false);
    assert.equal(h.db.prepare('SELECT count(*) AS count FROM videos').get().count, 0);
    assert.deepEqual(jobs(), []);
  } finally {
    h.db.exec('DROP TRIGGER reject_last_job');
  }

  assert.deepEqual(register(), ids);
  assert.deepEqual(register(), []);
  assert.deepEqual(jobs(), [
    ['download_thumbnail', ids[0]],
    ['download_thumbnail', ids[1]],
    ['download_video', ids[0]],
    ['download_audio', ids[0]],
    ['download_video', ids[1]],
    ['download_audio', ids[1]],
  ]);
});

test('manual addition reports exists if RSS inserts the video during metadata lookup', async () => {
  const { id } = h.seedChannel();
  const entry = { youtubeId: 'race0000001', title: 'RSS', date: '2026-01-01' };
  channels.updateChannelYoutubeId(id, 'UC1234567890123456789012');
  const { jobId } = queue.requestMetadata(entry.youtubeId);
  const lookup = Promise.withResolvers();
  const pending = metadataWorker(() => lookup.promise).runNextJob('catalog');
  assert.equal(h.db.isTransaction, false);
  assert.deepEqual(queue.metadataStatus(jobId), { status: 'processing' });
  assert.equal(queue.requestMetadata(entry.youtubeId).jobId, jobId);
  await pollRss({ ...dependencies, fetchFeed: async () => [entry] }, () => false);
  lookup.resolve({ ...entry, title: 'Manual' });
  await pending;
  assert.deepEqual(queue.metadataStatus(jobId), { status: 'done', result: 'exists' });
  assert.deepEqual(jobs(), [
    ['fetch_metadata', entry.youtubeId],
    ['download_thumbnail', entry.youtubeId],
  ]);
  assert.equal(h.db.prepare('SELECT channel_id FROM videos').get().channel_id, id);
});

test('RSS registration wins even when the final metadata attempt fails', async () => {
  const { id } = h.seedChannel();
  channels.updateChannelYoutubeId(id, 'UC1234567890123456789012');
  const entry = { youtubeId: 'race0000002', title: 'RSS', date: '2026-01-01' };
  const { jobId } = queue.requestMetadata(entry.youtubeId);
  const worker = metadataWorker(async () => {
    if (queue.getJobAdminById(jobId).attempts === 3) {
      await pollRss({ ...dependencies, fetchFeed: async () => [entry] }, () => false);
    }
    throw new Error('metadata lookup failed');
  });
  for (let i = 0; i < 3; i++) await worker.runNextJob('catalog');
  assert.deepEqual(queue.metadataStatus(jobId), { status: 'done', result: 'exists' });
  assert.equal(queue.getJobAdminById(jobId).error, '');
  assert.equal(h.db.prepare('SELECT channel_id FROM videos').get().channel_id, id);
  assert.deepEqual(jobs(), [
    ['fetch_metadata', entry.youtubeId],
    ['download_thumbnail', entry.youtubeId],
  ]);
});

test('manual registration and thumbnail roll back if completion fails, then retry once', async () => {
  const youtubeId = 'manual00002';
  const { jobId } = queue.requestMetadata(youtubeId);
  const worker = metadataWorker(async () => ({ youtubeId, title: 'Test', date: '' }));
  h.db.exec(`CREATE TEMP TRIGGER fail_finish BEFORE UPDATE OF result ON jobs
    BEGIN SELECT RAISE(ABORT,'failure with private data'); END`);
  try {
    await worker.runNextJob('catalog');
    assert.equal(videos.videoExists(youtubeId), false);
    assert.deepEqual(jobs(), [['fetch_metadata', youtubeId]]);
    assert.equal(queue.getJobAdminById(jobId).error, 'metadata_failed');
  } finally {
    h.db.exec('DROP TRIGGER fail_finish');
  }
  await worker.runNextJob('catalog');
  assert.deepEqual(queue.metadataStatus(jobId), { status: 'done', result: 'added' });
  assert.equal(queue.getJobAdminById(jobId).error, '');
  assert.deepEqual(jobs(), [
    ['fetch_metadata', youtubeId],
    ['download_thumbnail', youtubeId],
  ]);
});

test('concurrent POSTs share a priority job, status is admin-only and scoped to metadata', async () => {
  const cookie = h.sessionCookie(h.seedUser({ role: 'admin' })).header;
  const user = h.sessionCookie(h.seedUser()).header;
  const youtubeId = 'manual00003';
  const send = async () =>
    h.readJson(
      await h.sameOrigin('/api/video', {
        method: 'POST',
        cookie,
        json: { url: `https://youtu.be/${youtubeId}` },
      }),
      202,
    );
  const [a, b] = await Promise.all([send(), send()]);
  assert.deepEqual(a, b);
  assert.deepEqual(jobs(), [['fetch_metadata', youtubeId]]);
  assert.equal(h.db.prepare('SELECT priority FROM jobs').get().priority, 10);
  const path = `/api/admin/video/job/${a.jobId}`;
  await h.readJson(await h.noOrigin(path), 401);
  await h.readJson(await h.noOrigin(path, { cookie: user }), 403);
  await h.readJson(await h.noOrigin(`${path}x`, { cookie }), 400);
  const other = h.seedJob({ youtubeId, type: 'download_audio' });
  await h.readJson(await h.noOrigin(`/api/admin/video/job/${other.id}`, { cookie }), 404);
  assert.deepEqual(await h.readJson(await h.noOrigin(path, { cookie }), 200), {
    ok: true,
    status: 'pending',
  });
  h.seedVideo({ channelId: 1, youtubeId });
  let fetched = false;
  await metadataWorker(async () => {
    fetched = true;
  }).runNextJob('catalog');
  assert.equal(fetched, false);
  assert.deepEqual(await h.readJson(await h.noOrigin(path, { cookie }), 200), {
    ok: true,
    status: 'done',
    result: 'exists',
  });
});
