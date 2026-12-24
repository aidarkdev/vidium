import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const temporaryDirectory = await mkdtemp(join(tmpdir(), 'vidium-worker-runtime-test-'));
for (const directory of ['videos', 'audio', 'thumbs']) {
  await mkdir(join(temporaryDirectory, directory));
}

Object.assign(process.env, {
  PORT: '3000',
  HOST: '127.0.0.1',
  DB_PATH: join(temporaryDirectory, 'vidium.db'),
  MEDIA_DIR: join(temporaryDirectory, 'media'),
  DISK_HIGH_WATERMARK: '0.8',
  DISK_LOW_WATERMARK: '0.6',
  YTDLP_PROXY: '',
  PROXY_STATUS_PATH: '',
  YTDLP_COOKIES: '',
  CRAWL_INITIAL: '5',
  INVITE_CODE: 'worker-runtime-test-secret',
  SESSION_MAX_AGE: '60000',
  DEFAULT_LANG: 'en',
  ASSET_MANIFEST_PATH: join(temporaryDirectory, 'missing-asset-manifest.json'),
});

const { db } = await import('../../src/lib/db.ts');
const { createWorkerRuntime } = await import('../../src/worker.ts');
const { acquireWorkerLock } = await import('../../src/queue/worker-lock.ts');
const queue = await import('../../src/queue/repository.ts');
const { checkDisk } = await import('../../src/storage/disk.ts');
const shorts = await import('../../src/lib/shorts-cleaner.ts');
const { markShorts, setShortsCleanerEnabled } = shorts;
const { setVideoStatus } = await import('../../src/catalog/video-mutations.ts');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });
  return { promise, resolve, reject };
}

async function flushPromises() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function job(id, type, payload) {
  const row = {
    id,
    type,
    payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
  };
  if (type.startsWith('download_')) row.resource = payload.youtubeId ?? null;
  return row;
}

function createFakeDependencies(overrides = {}) {
  const queue = [];
  const intervals = [];
  const calls = {
    take: 0,
    complete: [],
    fail: [],
    resetStale: 0,
    enqueue: [],
    downloadVideo: [],
    downloadAudio: [],
    fetch: [],
    crawlChannel: [],
    fetchChapters: [],
    fetchFeed: [],
    checkDisk: 0,
    purgeExpired: 0,
    videoStatus: [],
    audioStatus: [],
    duration: [],
    insertVideos: [],
    chapters: [],
    getChannelById: [],
    updateChannelYoutubeId: [],
    updateLastCrawled: [],
    sleep: [],
    log: [],
    error: [],
    fatal: [],
  };

  const dependencies = {
    readLimits: () => ({ media_slots: 1, thumbnail_slots: 1, ytdlp_limit: 2 }),
    canStartYtdlp: () => true,
    recoverLiveChecks() {},
    async pollLiveChannels() {},
    setYtdlpLimit() {},
    drainYtdlp() {},
    mediaDir: temporaryDirectory,
    crawlInitial: 9,
    enqueue(type, payload) {
      calls.enqueue.push({ type, payload });
    },
    isMediaReady: () => false,
    createTake(group) {
      const types = {
        media: ['download_video', 'download_audio'],
        catalog: ['crawl_channel', 'fetch_metadata'],
        thumbnail: ['download_thumbnail'],
      }[group];
      return () => {
        calls.take++;
        const index = queue.findIndex((job) => types.includes(job.type));
        if (index !== -1) return queue.splice(index, 1)[0];
      };
    },
    complete(id) {
      calls.complete.push(id);
    },
    fail(id, error) {
      calls.fail.push({ id, error });
    },
    resetStale() {
      calls.resetStale++;
    },
    async downloadVideo(youtubeId, destDir) {
      calls.downloadVideo.push({ youtubeId, destDir });
      return 0;
    },
    async downloadAudio(youtubeId, destDir) {
      calls.downloadAudio.push({ youtubeId, destDir });
      return 0;
    },
    async remuxAudio() {},
    async fetch(url) {
      calls.fetch.push(url);
      return new Response('image');
    },
    async crawlChannel(url, start, end) {
      calls.crawlChannel.push({ url, start, end });
      return { channelYoutubeId: '', entries: [] };
    },
    async fetchChapters(youtubeId) {
      calls.fetchChapters.push(youtubeId);
      return [];
    },
    async fetchFeed(youtubeChannelId) {
      calls.fetchFeed.push(youtubeChannelId);
      return [];
    },
    shortsCleanerEnabled() {
      return false;
    },
    async fetchShortsFeed() {
      return [];
    },
    markShorts() {},
    cancelPendingShorts() {},
    prepareShortCleanup() {
      return new Set();
    },
    async removeShortFiles() {},
    finishShortCleanup() {},
    async checkDisk() {
      calls.checkDisk++;
    },
    purgeExpired() {
      calls.purgeExpired++;
    },
    setVideoStatus(youtubeId, status) {
      calls.videoStatus.push({ youtubeId, status });
    },
    setAudioStatus(youtubeId, status) {
      calls.audioStatus.push({ youtubeId, status });
    },
    setDurationIfZero(youtubeId, duration) {
      calls.duration.push({ youtubeId, duration });
    },
    insertVideos(entries, channelId, sourceType, beforeCommit) {
      calls.insertVideos.push({ entries, channelId, sourceType });
      const inserted = entries.map((entry) => entry.youtubeId);
      beforeCommit(inserted);
      return inserted;
    },
    setVideoChapters(youtubeId, chapters) {
      calls.chapters.push({ youtubeId, chapters });
    },
    getChannelById(channelId) {
      calls.getChannelById.push(channelId);
      return undefined;
    },
    getRssChannels() {
      return [];
    },
    updateChannelYoutubeId(channelId, youtubeChannelId) {
      calls.updateChannelYoutubeId.push({ channelId, youtubeChannelId });
    },
    updateLastCrawled(channelId) {
      calls.updateLastCrawled.push(channelId);
    },
    setInterval(handler, timeout) {
      const timer = { id: intervals.length + 1, handler, timeout, cleared: false };
      intervals.push(timer);
      return timer.id;
    },
    clearInterval(id) {
      const timer = intervals.find((candidate) => candidate.id === id);
      if (timer) timer.cleared = true;
    },
    async sleep(ms) {
      calls.sleep.push(ms);
    },
    log(...args) {
      calls.log.push(args);
    },
    error(...args) {
      calls.error.push(args);
    },
    fatal(error) {
      calls.fatal.push(error);
    },
    ...overrides,
  };

  return { dependencies, queue, intervals, calls };
}

test('repeated ticks keep one live poll while catalog and media jobs finish', async () => {
  const gate = deferred();
  let polls = 0;
  let stopping;
  const fake = createFakeDependencies({
    async downloadVideo(id, dir) {
      fs.writeFileSync(join(dir, `${id}.mp4`), 'video');
      return 1;
    },
    pollLiveChannels(stop) {
      stopping = stop;
      polls++;
      return gate.promise;
    },
  });
  fake.queue.push(
    job(1, 'crawl_channel', { channelId: 1, url: 'https://youtube.com/@news' }),
    job(2, 'download_video', { youtubeId: 'duringlive1' }),
  );
  const runtime = createWorkerRuntime(fake.dependencies);
  runtime.start();
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 10; i++) fake.intervals[0].handler();
  const beforeStop = stopping();
  const done = runtime.stop('SIGTERM');
  gate.resolve();
  await done;
  assert.deepEqual(fake.calls.complete.sort(), [1, 2]);
  assert.equal(beforeStop, false);
  assert.equal(stopping(), true);
  assert.equal(polls, 1);
});

test('video success transitions downloading to ready, persists positive duration and chapters', async () => {
  const download = deferred();
  const chapters = [{ title: 'Intro', start: 0, end: 15 }];
  const fake = createFakeDependencies({
    downloadVideo(youtubeId, destDir) {
      fake.calls.downloadVideo.push({ youtubeId, destDir });
      return download.promise;
    },
    async fetchChapters(youtubeId) {
      fake.calls.fetchChapters.push(youtubeId);
      return chapters;
    },
  });
  fake.queue.push(job(1, 'download_video', { youtubeId: 'video000001' }));
  const runtime = createWorkerRuntime(fake.dependencies);

  const processing = runtime.runNextJob('media');
  assert.deepEqual(fake.calls.videoStatus, [{ youtubeId: 'video000001', status: 'downloading' }]);
  assert.deepEqual(fake.calls.complete, []);

  await writeFile(join(temporaryDirectory, 'videos/video000001.mp4'), 'video');
  download.resolve(321);
  await processing;

  assert.deepEqual(fake.calls.videoStatus, [
    { youtubeId: 'video000001', status: 'downloading' },
    { youtubeId: 'video000001', status: 'ready' },
  ]);
  assert.deepEqual(fake.calls.duration, [{ youtubeId: 'video000001', duration: 321 }]);
  assert.deepEqual(fake.calls.chapters, [{ youtubeId: 'video000001', chapters }]);
  assert.deepEqual(fake.calls.complete, [1]);
  assert.deepEqual(fake.calls.fail, []);
});

test('audio success transitions downloading to ready and ignores a non-positive duration', async () => {
  const chapters = [{ title: 'Part', start: 10, end: 20 }];
  const fake = createFakeDependencies({
    async downloadAudio(youtubeId, destDir) {
      fake.calls.downloadAudio.push({ youtubeId, destDir });
      await writeFile(join(destDir, `${youtubeId}.m4a`), 'audio');
      return 0;
    },
    async fetchChapters(youtubeId) {
      fake.calls.fetchChapters.push(youtubeId);
      return chapters;
    },
  });
  fake.queue.push(job(2, 'download_audio', { youtubeId: 'audio000001' }));

  await createWorkerRuntime(fake.dependencies).runNextJob('media');

  assert.deepEqual(fake.calls.audioStatus, [
    { youtubeId: 'audio000001', status: 'downloading' },
    { youtubeId: 'audio000001', status: 'ready' },
  ]);
  assert.deepEqual(fake.calls.duration, []);
  assert.deepEqual(fake.calls.chapters, [{ youtubeId: 'audio000001', chapters }]);
  assert.deepEqual(fake.calls.complete, [2]);
});

test('conflicting SQLite and JSON resource keys fail without updating either video', async (t) => {
  t.after(() => db.exec('DELETE FROM jobs; DELETE FROM videos'));
  db.exec(`INSERT INTO videos(uid,youtube_id,video_status) VALUES
    ('first','conflict001','downloading'), ('last','conflict002','downloading');
    INSERT INTO jobs(type,payload) VALUES
    ('download_video','{"youtubeId":"conflict001","youtubeId":"conflict002"}')`);
  const fake = createFakeDependencies({ ...queue });
  await createWorkerRuntime(fake.dependencies).runNextJob('media');
  assert.equal(queue.getRecentJobs()[0].error, 'invalid video ID');
  assert.deepEqual(fake.calls.downloadVideo, []);
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM videos WHERE video_status='downloading'").get().n,
    2,
  );
});

test('a download marked during execution finishes its attempt but cannot retry', async (t) => {
  const youtubeId = 'short000011';
  t.after(() => {
    setShortsCleanerEnabled(false);
    db.exec('DELETE FROM jobs; DELETE FROM videos');
  });
  db.prepare('INSERT INTO videos (channel_id, uid, youtube_id) VALUES (1, ?, ?)').run(
    'shortuid00000011',
    youtubeId,
  );
  setShortsCleanerEnabled(true);
  const download = deferred();
  const fake = createFakeDependencies({
    ...queue,
    setVideoStatus,
    downloadVideo: () => download.promise,
  });
  queue.enqueue('download_video', { youtubeId });
  const runtime = createWorkerRuntime(fake.dependencies);
  const running = runtime.runNextJob('media');
  markShorts(1, [youtubeId]);
  assert.equal(queue.getRecentJobs()[0].status, 'processing');
  download.reject(new Error('interrupted'));
  await running;
  assert.equal(await runtime.runNextJob('media'), false);
  const [failed] = queue.getRecentJobs();
  assert.equal(failed.status, 'failed');
  assert.equal(failed.attempts, 1);
  assert.equal(failed.error, 'interrupted');
  assert.equal(
    db.prepare('SELECT video_status FROM videos WHERE youtube_id=?').get(youtubeId).video_status,
    'downloading',
  );
});

test('startup cancels restored Shorts before taking jobs even when cleaner is off', async (t) => {
  t.after(() => db.exec('DELETE FROM jobs; DELETE FROM videos'));
  const youtubeId = 'short000012';
  db.prepare(
    "INSERT INTO videos (uid, youtube_id, short_marked_at) VALUES (?, ?, '2000-01-01T00:00:00Z')",
  ).run('shortuid00000012', youtubeId);
  db.prepare(
    "INSERT INTO jobs (type, payload, status) VALUES ('download_audio', ?, 'processing')",
  ).run(JSON.stringify({ youtubeId }));
  const fake = createFakeDependencies({
    ...queue,
    createTake(group) {
      const take = queue.createTake(group);
      return () => {
        assert.equal(queue.getRecentJobs().length, 0);
        return take();
      };
    },
  });
  const runtime = createWorkerRuntime(fake.dependencies);
  runtime.start();
  await runtime.stop('SIGTERM');
  assert.deepEqual(fake.calls.fatal, []);
  assert.deepEqual(queue.getRecentJobs(), []);
});

test('late downloads of old Shorts are discarded without blocking a crawl or normal retries', async (t) => {
  t.after(() => db.exec('DELETE FROM jobs; DELETE FROM videos'));
  const youtubeId = 'short000013';
  db.prepare(
    "INSERT INTO videos (uid, youtube_id, short_marked_at) VALUES (?, ?, '2000-01-01T00:00:00Z')",
  ).run('shortuid00000013', youtubeId);
  for (const type of ['download_video', 'download_audio', 'download_thumbnail']) {
    queue.enqueue(type, { youtubeId });
  }
  queue.enqueue('crawl_channel', { youtubeId, channelId: 1, url: 'https://youtube.com/@channel' });
  queue.enqueue('download_video', { youtubeId: 'other000001' });
  const fake = createFakeDependencies({ ...queue });
  const runtime = createWorkerRuntime(fake.dependencies);
  await runtime.runNextJob('catalog');
  assert.equal(fake.calls.crawlChannel.length, 1);
  assert.deepEqual(fake.calls.downloadVideo, []);
  assert.deepEqual(fake.calls.downloadAudio, []);
  assert.deepEqual(fake.calls.fetch, []);
  const media = queue.createTake('media');
  const normal = media();
  queue.fail(normal.id, 'temporary');
  assert.equal(media().id, normal.id);
});

test('Shorts cleanup waits for an active download even if its job row is missing', async (t) => {
  const youtubeId = 'short000014';
  t.after(() => {
    setShortsCleanerEnabled(false);
    db.exec('DELETE FROM jobs; DELETE FROM videos');
  });
  db.prepare('INSERT INTO videos (channel_id, uid, youtube_id) VALUES (1, ?, ?)').run(
    'shortuid00000014',
    youtubeId,
  );
  const status = () =>
    db.prepare('SELECT video_status FROM videos WHERE youtube_id = ?').get(youtubeId).video_status;
  const files = [
    'videos/short000014.mp4',
    'videos/short000014.mp4.part',
    'audio/short000014.m4a.remux',
    'thumbs/short000014.jpg',
  ].map((name) => join(temporaryDirectory, name));
  for (const file of files) await writeFile(file, 'media');
  const download = deferred();
  const fake = createFakeDependencies({
    ...queue,
    ...shorts,
    setVideoStatus,
    downloadVideo: () => download.promise,
  });
  const runtime = createWorkerRuntime(fake.dependencies);
  setShortsCleanerEnabled(true);
  queue.enqueue('download_video', { youtubeId });
  const running = runtime.runNextJob('media');
  db.prepare('DELETE FROM jobs WHERE id=?').run(queue.getRecentJobs()[0].id);
  markShorts(1, [youtubeId]);
  assert.ok(shorts.prepareShortCleanup().has(youtubeId));
  await runtime.startShortsPoll();
  assert.equal(status(), 'downloading');
  for (const file of files) assert.ok(fs.existsSync(file));

  download.resolve(1);
  await running;
  assert.equal(status(), 'ready');
  await runtime.startShortsPoll();
  assert.equal(status(), 'none');
  for (const file of files) assert.ok(!fs.existsSync(file));
  assert.deepEqual(fake.calls.error, []);
});

test('Shorts pass is independent, non-overlapping, pauses in-flight marks and resumes cleanup', async () => {
  const fetched = deferred();
  const youtubeChannelId = 'UCXuqSBlHAE6Xw-yeJA0Tunw';
  const calls = { fetch: 0, mark: 0, cleanup: 0, finish: 0 };
  let enabled = true;
  const fake = createFakeDependencies({
    shortsCleanerEnabled: () => enabled,
    getRssChannels: () => [{ id: 2, youtubeChannelId }],
    fetchShortsFeed: async () => {
      calls.fetch++;
      return fetched.promise;
    },
    markShorts: () => {
      calls.mark++;
    },
    prepareShortCleanup: () => new Set(['short000001']),
    removeShortFiles: async (_, ids) => {
      calls.cleanup++;
      return ids;
    },
    finishShortCleanup: () => {
      calls.finish++;
    },
  });
  const runtime = createWorkerRuntime(fake.dependencies);
  runtime.start();
  await flushPromises();
  assert.equal(calls.fetch, 1);
  const running = runtime.startShortsPoll();
  assert.equal(calls.fetch, 1);
  enabled = false;
  fetched.resolve(['short000001']);
  await running;
  assert.deepEqual(calls, { fetch: 1, mark: 0, cleanup: 0, finish: 0 });
  await runtime.startShortsPoll();
  assert.equal(calls.fetch, 1);
  enabled = true;
  await runtime.startShortsPoll();
  assert.deepEqual(calls, { fetch: 2, mark: 1, cleanup: 1, finish: 1 });
  await runtime.stop('SIGTERM');
});

test('a failed Shorts feed does not prevent cleanup of previously marked IDs', async () => {
  let cleaned = 0;
  const fake = createFakeDependencies({
    shortsCleanerEnabled: () => true,
    getRssChannels: () => [{ id: 2, youtubeChannelId: 'UCXuqSBlHAE6Xw-yeJA0Tunw' }],
    fetchShortsFeed: async () => {
      throw new Error('503');
    },
    prepareShortCleanup: () => new Set(['short000001']),
    removeShortFiles: async (_, ids) => {
      cleaned++;
      return ids;
    },
  });
  await createWorkerRuntime(fake.dependencies).startShortsPoll();
  assert.equal(cleaned, 1);
  assert.equal(fake.calls.error.length, 1);
});

for (const kind of ['video', 'audio']) {
  test(`${kind} failure leaves the status decision to the queue`, async () => {
    const type = `download_${kind}`;
    const fake = createFakeDependencies({
      async downloadVideo() {
        throw new Error('download failed');
      },
      async downloadAudio() {
        throw new Error('download failed');
      },
    });
    const youtubeId = `${kind}fail01`;
    fake.queue.push(job(3, type, { youtubeId }));

    await createWorkerRuntime(fake.dependencies).runNextJob('media');

    const statusCalls = kind === 'video' ? fake.calls.videoStatus : fake.calls.audioStatus;
    assert.deepEqual(statusCalls, [{ youtubeId, status: 'downloading' }]);
    assert.deepEqual(fake.calls.fail, [{ id: 3, error: 'download failed' }]);
    assert.deepEqual(fake.calls.complete, []);
  });
}

test('chapter failure does not cancel a successful media download', async () => {
  const fake = createFakeDependencies({
    async downloadVideo(youtubeId, destDir) {
      await writeFile(join(destDir, `${youtubeId}.mp4`), 'video');
      return 42;
    },
    async fetchChapters() {
      throw new Error('chapters unavailable');
    },
  });
  fake.queue.push(job(4, 'download_video', { youtubeId: 'chapterfail' }));

  await createWorkerRuntime(fake.dependencies).runNextJob('media');

  assert.deepEqual(fake.calls.videoStatus, [
    { youtubeId: 'chapterfail', status: 'downloading' },
    { youtubeId: 'chapterfail', status: 'ready' },
  ]);
  assert.deepEqual(fake.calls.complete, [4]);
  assert.deepEqual(fake.calls.fail, []);
  assert.match(String(fake.calls.error[0][0]), /chapter fetch failed/);
});

test('thumbnail jobs skip existing files and download missing files', async () => {
  await writeFile(join(temporaryDirectory, 'thumbs/existing001.jpg'), 'image');
  const fake = createFakeDependencies();
  fake.queue.push(job(5, 'download_thumbnail', { youtubeId: 'existing001' }));
  fake.queue.push(job(6, 'download_thumbnail', { youtubeId: 'missing0001' }));
  const runtime = createWorkerRuntime(fake.dependencies);

  await runtime.runNextJob('thumbnail');
  await runtime.runNextJob('thumbnail');

  assert.deepEqual(fake.calls.fetch, ['https://i.ytimg.com/vi/missing0001/mqdefault.jpg']);
  assert.deepEqual(fake.calls.complete, [5, 6]);
});

test('invalid stored channel URLs fail before reaching the crawler', async () => {
  const fake = createFakeDependencies();
  const runtime = createWorkerRuntime(fake.dependencies);
  const urls = ['https://example.com/@channel', 'https://youtube.com/@bad%2Fpath', '--version'];
  for (const [index, url] of urls.entries()) {
    fake.queue.push(job(index + 1, 'crawl_channel', { channelId: 17, url }));
    assert.equal(await runtime.runNextJob('catalog'), true);
  }
  assert.deepEqual(fake.calls.crawlChannel, []);
  assert.deepEqual(fake.calls.complete, []);
  assert.deepEqual(
    fake.calls.fail,
    urls.map((_, index) => ({ id: index + 1, error: 'invalid crawl payload' })),
  );
});

test('crawl inserts new videos and creates thumbnail and enabled auto-download jobs', async () => {
  const entries = [
    { youtubeId: 'newvideo001', title: 'New', date: '2026-08-16', duration: 10 },
    { youtubeId: 'knownvideo1', title: 'Known', date: '2026-08-15', duration: 20 },
  ];
  const fake = createFakeDependencies({
    async crawlChannel(url, start, end) {
      fake.calls.crawlChannel.push({ url, start, end });
      return { channelYoutubeId: 'UC_NEW_ID', entries };
    },
    insertVideos(receivedEntries, channelId, sourceType, beforeCommit) {
      fake.calls.insertVideos.push({ entries: receivedEntries, channelId, sourceType });
      beforeCommit(['newvideo001']);
      return ['newvideo001'];
    },
    getChannelById(channelId) {
      fake.calls.getChannelById.push(channelId);
      return { autoDownloadVideo: true, autoDownloadAudio: true };
    },
  });
  const url = 'https://www.youtube.com/@Канал/streams';
  fake.queue.push(job(7, 'crawl_channel', { channelId: 17, url }));

  await createWorkerRuntime(fake.dependencies).runNextJob('catalog');

  assert.deepEqual(fake.calls.crawlChannel, [{ url, start: 1, end: 9 }]);
  assert.deepEqual(fake.calls.insertVideos, [{ entries, channelId: 17, sourceType: 'channel' }]);
  assert.deepEqual(fake.calls.enqueue, [
    { type: 'download_thumbnail', payload: { youtubeId: 'newvideo001' } },
    { type: 'download_video', payload: { youtubeId: 'newvideo001' } },
    { type: 'download_audio', payload: { youtubeId: 'newvideo001' } },
  ]);
  assert.deepEqual(fake.calls.videoStatus, [{ youtubeId: 'newvideo001', status: 'queued' }]);
  assert.deepEqual(fake.calls.audioStatus, [{ youtubeId: 'newvideo001', status: 'queued' }]);
  assert.deepEqual(fake.calls.updateChannelYoutubeId, [
    { channelId: 17, youtubeChannelId: 'UC_NEW_ID' },
  ]);
  assert.deepEqual(fake.calls.complete, [7]);
});

test('malformed JSON fails its job and the running drain continues instead of crashing', async (t) => {
  const started = deferred();
  const download = deferred();
  const fake = createFakeDependencies({
    downloadVideo(id, _dir, slot) {
      started.resolve([id, slot]);
      return download.promise;
    },
  });
  fake.queue.push(job(8, 'download_video', '{malformed'));
  fake.queue.push(job(9, 'download_video', { youtubeId: 'afterfail01' }));
  const runtime = createWorkerRuntime(fake.dependencies);
  t.after(() => {
    download.reject(new Error('test download stopped'));
    return runtime.stop('test');
  });

  runtime.start();
  assert.deepEqual(await started.promise, ['afterfail01', 'media-1']);

  assert.equal(fake.calls.fail.length, 1);
  assert.equal(fake.calls.fail[0].id, 8);
  assert.equal(fake.calls.fail[0].error, 'invalid job JSON');
  assert.deepEqual(fake.calls.error, [['job 8 (download_video) failed:', 'invalid job JSON']]);
  assert.deepEqual(fake.calls.complete, []);
  assert.equal(fake.calls.fatal.length, 0);
});

test('RSS continues after one channel fails and mutates data only for successful fetches', async () => {
  const entriesByChannel = {
    UC_ONE: [{ youtubeId: 'rssvideo001', title: 'One', date: '2026-08-16' }],
    UC_THREE: [{ youtubeId: 'rssaudio001', title: 'Three', date: '2026-08-16' }],
  };
  const fake = createFakeDependencies({
    getRssChannels() {
      return [
        {
          id: 1,
          youtubeChannelId: 'UC_ONE',
          autoDownloadVideo: true,
          autoDownloadAudio: false,
        },
        {
          id: 2,
          youtubeChannelId: 'UC_FAIL',
          autoDownloadVideo: true,
          autoDownloadAudio: true,
        },
        {
          id: 3,
          youtubeChannelId: 'UC_THREE',
          autoDownloadVideo: false,
          autoDownloadAudio: true,
        },
      ];
    },
    async fetchFeed(youtubeChannelId) {
      fake.calls.fetchFeed.push(youtubeChannelId);
      if (youtubeChannelId === 'UC_FAIL') throw new Error('feed failed');
      return entriesByChannel[youtubeChannelId];
    },
  });

  await createWorkerRuntime(fake.dependencies).startRssPoll();

  assert.deepEqual(fake.calls.fetchFeed, ['UC_ONE', 'UC_FAIL', 'UC_THREE']);
  assert.deepEqual(
    fake.calls.insertVideos.map(({ channelId }) => channelId),
    [1, 3],
  );
  assert.deepEqual(fake.calls.updateLastCrawled, [1, 3]);
  assert.deepEqual(fake.calls.enqueue, [
    { type: 'download_thumbnail', payload: { youtubeId: 'rssvideo001' } },
    { type: 'download_video', payload: { youtubeId: 'rssvideo001' } },
    { type: 'download_thumbnail', payload: { youtubeId: 'rssaudio001' } },
    { type: 'download_audio', payload: { youtubeId: 'rssaudio001' } },
  ]);
  assert.equal(fake.calls.error.length, 1);
});

test('parallel RSS poll requests share one active promise', async () => {
  const feed = deferred();
  const fake = createFakeDependencies({
    getRssChannels() {
      return [
        {
          id: 1,
          youtubeChannelId: 'UC_ONE',
          autoDownloadVideo: false,
          autoDownloadAudio: false,
        },
      ];
    },
    fetchFeed(youtubeChannelId) {
      fake.calls.fetchFeed.push(youtubeChannelId);
      return feed.promise;
    },
  });
  const runtime = createWorkerRuntime(fake.dependencies);

  const first = runtime.startRssPoll();
  const second = runtime.startRssPoll();

  assert.equal(first, second);
  assert.deepEqual(fake.calls.fetchFeed, ['UC_ONE']);
  feed.resolve([]);
  await first;
});

test('stop between RSS channels prevents the next channel from starting', async () => {
  const betweenChannels = deferred();
  const fake = createFakeDependencies({
    getRssChannels() {
      return [
        {
          id: 1,
          youtubeChannelId: 'UC_ONE',
          autoDownloadVideo: false,
          autoDownloadAudio: false,
        },
        {
          id: 2,
          youtubeChannelId: 'UC_TWO',
          autoDownloadVideo: false,
          autoDownloadAudio: false,
        },
      ];
    },
    sleep(ms) {
      fake.calls.sleep.push(ms);
      return betweenChannels.promise;
    },
  });
  const runtime = createWorkerRuntime(fake.dependencies);
  const poll = runtime.startRssPoll();
  await flushPromises();
  assert.deepEqual(fake.calls.fetchFeed, ['UC_ONE']);

  const stopping = runtime.stop('test');
  betweenChannels.resolve();
  await stopping;
  await poll;

  assert.deepEqual(fake.calls.fetchFeed, ['UC_ONE']);
});

test('start is idempotent, resets stale jobs once and installs each lifecycle timer once', async () => {
  const feed = deferred();
  const fake = createFakeDependencies({
    getRssChannels() {
      return [
        {
          id: 1,
          youtubeChannelId: 'UC_ONE',
          autoDownloadVideo: false,
          autoDownloadAudio: false,
        },
      ];
    },
    fetchFeed(youtubeChannelId) {
      fake.calls.fetchFeed.push(youtubeChannelId);
      return feed.promise;
    },
  });
  const runtime = createWorkerRuntime(fake.dependencies);

  runtime.start();
  runtime.start();
  runtime.startRssPoll();

  assert.equal(fake.calls.resetStale, 1);
  assert.deepEqual(
    fake.intervals.map((timer) => timer.timeout),
    [2000, 30 * 60 * 1000, 30 * 60 * 1000, 5 * 60 * 1000, 60 * 60 * 1000],
  );
  assert.deepEqual(fake.calls.fetchFeed, ['UC_ONE']);
  feed.resolve([]);
  await runtime.stop('test');
});

test('disk and session timers perform only their corresponding maintenance work', async () => {
  const fake = createFakeDependencies({
    async checkDisk(onDeleted) {
      fake.calls.checkDisk++;
      onDeleted({ youtubeId: 'diskvideo01', type: 'video' });
      onDeleted({ youtubeId: 'diskaudio01', type: 'audio' });
    },
  });
  const runtime = createWorkerRuntime(fake.dependencies);
  runtime.start();
  await flushPromises();

  fake.intervals.find((timer) => timer.timeout === 5 * 60 * 1000).handler();
  await flushPromises();
  assert.deepEqual(fake.calls.videoStatus, [{ youtubeId: 'diskvideo01', status: 'none' }]);
  assert.deepEqual(fake.calls.audioStatus, [{ youtubeId: 'diskaudio01', status: 'none' }]);
  assert.equal(fake.calls.purgeExpired, 0);

  fake.intervals.find((timer) => timer.timeout === 60 * 60 * 1000).handler();
  assert.equal(fake.calls.purgeExpired, 1);
  assert.equal(fake.calls.checkDisk, 1);
  await runtime.stop('test');
});

test('disk pressure protects running and resumable files and evicts orphaned work first', async (t) => {
  const mediaDir = process.env.MEDIA_DIR;
  const videos = join(mediaDir, 'videos');
  const audio = join(mediaDir, 'audio');
  await mkdir(videos, { recursive: true });
  await mkdir(audio, { recursive: true });
  const orphan = join(videos, 'orphan00001.mp4.part');
  let pressure = false;
  t.mock.method(fs, 'statfsSync', () => ({
    blocks: 100,
    bsize: 4096,
    bavail: pressure || fs.existsSync(orphan) ? 1 : 50,
  }));
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    db.exec('DELETE FROM jobs');
  });
  const download = deferred();
  const fake = createFakeDependencies({
    ...queue,
    mediaDir,
    checkDisk,
    downloadAudio: () => download.promise,
  });
  queue.enqueue('download_audio', { youtubeId: 'active00001' });
  const runtime = createWorkerRuntime(fake.dependencies);
  runtime.start();
  const [job] = queue.getRecentJobs();
  assert.equal(job.status, 'processing');
  // Simulate out-of-band row loss to exercise the in-memory guard alone.
  db.prepare('DELETE FROM jobs WHERE id=?').run(job.id);
  queue.enqueue('download_video', { youtubeId: 'active00002' });
  queue.createTake('media')();
  queue.enqueue('download_video', { youtubeId: 'queued00001' });
  for (const name of [
    'active00001.m4a',
    'active00001.m4a.abc.remux',
    'orphan00001.m4a.abc.remux',
  ]) {
    await writeFile(join(audio, name), 'audio');
  }
  const protectedFiles = ['active00002.mp4', 'active00002.mp4.part', 'queued00001.mp4.part'];
  for (const name of [...protectedFiles, 'orphan00001.mp4.part', 'cached00001.mp4']) {
    await writeFile(join(videos, name), 'video');
  }
  const timer = fake.intervals.find((timer) => timer.timeout === 5 * 60 * 1000);
  timer.handler();
  assert.deepEqual((await readdir(audio)).sort(), ['active00001.m4a', 'active00001.m4a.abc.remux']);
  assert.deepEqual((await readdir(videos)).sort(), [...protectedFiles, 'cached00001.mp4'].sort());
  assert.deepEqual(fake.calls.videoStatus, []);
  pressure = true;
  timer.handler();
  assert.deepEqual((await readdir(videos)).sort(), protectedFiles);
  assert.deepEqual(fake.calls.videoStatus, [{ youtubeId: 'cached00001', status: 'none' }]);
  assert.deepEqual(fake.calls.audioStatus, [{ youtubeId: 'active00001', status: 'downloading' }]);
  const stopping = runtime.stop('SIGTERM');
  download.resolve(1);
  await stopping;
  assert.deepEqual(fake.calls.error, []);
  assert.equal(fake.calls.audioStatus.at(-1).status, 'ready');

  const deleted = [];
  await checkDisk((file) => deleted.push(file));
  assert.deepEqual(deleted, [{ youtubeId: 'active00001', type: 'audio' }]);
  assert.deepEqual(await readdir(audio), []);
});

test('resize 1 → 3 → 0 → 2 retains remux and chapter ownership and last good settings', async () => {
  let limits;
  const remux = deferred();
  const chapters = deferred();
  const starts = [];
  const chapterSlots = [];
  const next = deferred();
  const fake = createFakeDependencies({
    readLimits() {
      if (!limits) throw new Error('unavailable');
      return limits;
    },
    async downloadAudio(id, dir, slot) {
      starts.push([id, slot]);
      fs.writeFileSync(join(dir, `${id}.m4a`), 'audio');
      return 1;
    },
    async remuxAudio(path) {
      if (path.endsWith('resize00001.m4a')) await remux.promise;
    },
    async fetchChapters(id, slot) {
      chapterSlots.push([id, slot]);
      if (id === 'resize00002') await chapters.promise;
      if (id === 'resize00004') await next.promise;
      return [];
    },
  });
  for (let i = 1; i <= 5; i++)
    fake.queue.push(job(i, 'download_audio', { youtubeId: `resize0000${i}` }));
  const runtime = createWorkerRuntime(fake.dependencies);
  runtime.start();
  const tick = fake.intervals[0].handler;
  const resize = (media_slots) => {
    limits = { media_slots, thumbnail_slots: 1, ytdlp_limit: 4 };
    tick();
  };
  assert.equal(fake.calls.take, 0);
  resize(1);
  assert.equal(starts.length, 1);
  resize(3);
  tick();
  assert.deepEqual(
    starts.map((pair) => pair[1]),
    ['media-1', 'media-2', 'media-3'],
  );
  resize(0);
  limits = undefined;
  tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(fake.calls.complete, [3]);
  assert.equal(starts.length, 3);
  resize(2);
  assert.equal(starts.length, 3);
  remux.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(starts[3], ['resize00004', 'media-1']);
  const stop = runtime.stop('SIGINT');
  chapters.resolve();
  next.resolve();
  await stop;
  assert.deepEqual(chapterSlots.sort(), starts);
  assert.equal(fake.queue.length, 1);
});

test('proxy cooldown gates SQLite claims and queued calls, one probe doubles delay, thumbnails continue', async (t) => {
  const { createRegistry } = await import('../../src/infrastructure/ytdlp-executor.ts');
  const registry = createRegistry('', '', true);
  let now = 10000;
  t.mock.method(Date, 'now', () => now);
  const starts = [];
  const fake = createFakeDependencies({
    ...queue,
    readLimits: () => ({ media_slots: 3, thumbnail_slots: 2, ytdlp_limit: 1 }),
    canStartYtdlp: registry.canStart,
    setYtdlpLimit: registry.setLimit,
    drainYtdlp: registry.drain,
    downloadVideo(id, _dir, slot) {
      return registry.execute(slot, async () => {
        starts.push(id);
        throw new Error('yt-dlp exited with code 1: proxy_connection_failed');
      });
    },
  });
  db.exec('DELETE FROM jobs');
  t.after(() => db.exec('DELETE FROM jobs'));
  for (let i = 1; i <= 9; i++) queue.enqueue('download_video', { youtubeId: `tunnel0000${i}` });
  const runtime = createWorkerRuntime(fake.dependencies);
  runtime.start();
  const tick = fake.intervals[0].handler;
  await new Promise((resolve) => setImmediate(resolve));
  queue.enqueue('crawl_channel', { channelId: 1, url: 'https://youtube.com/@later' });
  queue.enqueue('download_thumbnail', { youtubeId: 'tunnel00001' });
  tick();
  assert.equal(fake.calls.fetch.length, 1);
  assert.equal(starts.length, 1);
  now += 5000;
  tick();
  tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(starts.length, 2);
  now += 9999;
  tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(starts.length, 2);
  assert.equal(fake.calls.crawlChannel.length, 0);
  assert.equal(queue.getRecentJobs().filter((j) => j.attempts === 0).length, 7);
  await runtime.stop('SIGTERM');
  assert.equal(starts.length, 3);
  assert.equal(queue.getRecentJobs()[0].status, 'done');
});

test('three SQLite consumers advance independently, claim once and drain on stop', async (t) => {
  t.after(() => db.exec('DELETE FROM jobs'));
  const youtubeId = 'parallel001';
  const crawl = deferred();
  const video = deferred();
  const thumbnail = deferred();
  const nextCrawl = deferred();
  const nextMedia = deferred();
  const nextThumb = deferred();
  const fake = createFakeDependencies({
    ...queue,
    crawlChannel(url) {
      if (url === 'https://youtube.com/@first') return crawl.promise;
      nextCrawl.resolve();
      return { entries: [] };
    },
    downloadVideo: () => video.promise,
    async downloadAudio(id, dir) {
      nextMedia.resolve();
      await writeFile(join(dir, `${id}.m4a`), 'audio');
      return 1;
    },
    async fetch(url) {
      if (url.includes(youtubeId)) return thumbnail.promise;
      nextThumb.resolve();
      return new Response('second');
    },
  });
  queue.enqueue('download_video', { youtubeId });
  queue.enqueue('download_audio', { youtubeId });
  queue.enqueue('crawl_channel', { channelId: 1, url: 'https://youtube.com/@first' });
  queue.enqueue('crawl_channel', { channelId: 2, url: 'https://youtube.com/@second' });
  queue.enqueue('download_thumbnail', { youtubeId });
  queue.enqueue('download_thumbnail', { youtubeId: 'parallel002' });
  const runtime = createWorkerRuntime(fake.dependencies);
  runtime.start();
  const tick = fake.intervals.find((timer) => timer.timeout === 2000).handler;
  tick();
  tick();
  const state = () =>
    queue
      .getRecentJobs()
      .reverse()
      .map((job) => job.status);
  assert.equal(db.isTransaction, false);
  assert.deepEqual(state(), [
    'processing',
    'pending',
    'processing',
    'pending',
    'processing',
    'pending',
  ]);
  thumbnail.resolve(new Response('first'));
  await nextThumb.promise;
  assert.equal(state()[4], 'done');
  await writeFile(join(temporaryDirectory, `videos/${youtubeId}.mp4`), 'video');
  video.resolve(42);
  await nextMedia.promise;
  assert.equal(state()[0], 'done');
  assert.equal(state()[2], 'processing');
  crawl.resolve({ entries: [] });
  await nextCrawl.promise;
  await runtime.stop('SIGTERM');
  assert.deepEqual(state(), Array(6).fill('done'));
  assert.ok(queue.getRecentJobs().every((job) => job.attempts === 1));
  assert.deepEqual(fake.calls.fatal, []);
});

test('shutdown waits for all consumers and maintenance without claiming follow-up jobs', async (t) => {
  t.after(() => db.exec('DELETE FROM jobs'));
  const metadata = deferred();
  const chapters = deferred();
  const thumb = deferred();
  const disk = deferred();
  const downloadsDone = deferred();
  const youtubeId = 'stopping001';
  await writeFile(join(temporaryDirectory, `videos/${youtubeId}.mp4`), 'video');
  const fake = createFakeDependencies({
    ...queue,
    videoExists: () => false,
    complete(id) {
      queue.complete(id);
      if (queue.getRecentJobs().filter((job) => job.status === 'done').length === 3)
        downloadsDone.resolve();
    },
    fetchMeta: () => metadata.promise,
    fetchChapters: () => chapters.promise,
    fetch: () => thumb.promise,
    checkDisk: () => disk.promise,
  });
  const { jobId } = queue.requestMetadata('stopping002');
  queue.enqueue('download_video', { youtubeId });
  queue.enqueue('download_thumbnail', { youtubeId });
  const runtime = createWorkerRuntime(fake.dependencies);
  runtime.start();
  await flushPromises();
  for (const timer of fake.intervals) timer.handler();
  queue.enqueue('crawl_channel', { channelId: 1, url: 'https://youtube.com/@later' });
  queue.enqueue('download_audio', { youtubeId });
  queue.enqueue('download_thumbnail', { youtubeId: 'stopping003' });
  let stopped = false;
  const stop = runtime.stop('SIGINT').then(() => {
    stopped = true;
  });
  metadata.resolve({ youtubeId: 'stopping002', title: 'New', date: '' });
  await flushPromises();
  assert.deepEqual(queue.metadataStatus(jobId), { status: 'done', result: 'added' });
  assert.equal(stopped, false);
  chapters.resolve([]);
  thumb.resolve(new Response('image'));
  await downloadsDone.promise;
  await flushPromises();
  assert.equal(stopped, false);
  disk.resolve();
  await stop;
  const jobs = queue.getRecentJobs();
  assert.equal(jobs.filter((job) => job.status === 'done').length, 3);
  assert.equal(jobs.filter((job) => job.status === 'pending' && job.attempts === 0).length, 4);
  assert.deepEqual(fake.calls.fatal, []);
});

test('restart after publication resumes chapters without downloading or remuxing ready files', async (t) => {
  t.after(() => db.exec('DELETE FROM jobs; DELETE FROM videos'));
  const youtubeId = 'recover0001';
  db.prepare(`INSERT INTO videos(uid,youtube_id,video_status,audio_status)
    VALUES ('recoveruid',?,'ready','ready')`).run(youtubeId);
  for (const type of ['download_video', 'download_audio']) {
    db.prepare(`INSERT INTO jobs(type,payload,status,attempts) VALUES (?,?,'processing',2)`).run(
      type,
      JSON.stringify({ youtubeId }),
    );
  }
  await writeFile(join(temporaryDirectory, `videos/${youtubeId}.mp4`), 'video');
  await writeFile(join(temporaryDirectory, `audio/${youtubeId}.m4a`), 'audio');
  const done = deferred();
  const fake = createFakeDependencies({
    ...queue,
    async remuxAudio() {
      assert.fail('already remuxed');
    },
    complete(id) {
      queue.complete(id);
      if (queue.getRecentJobs().every((job) => job.status === 'done')) done.resolve();
    },
  });
  const runtime = createWorkerRuntime(fake.dependencies);
  runtime.start();
  await done.promise;
  await runtime.stop('SIGINT');
  assert.deepEqual(fake.calls.fetchChapters, [youtubeId, youtubeId]);
  assert.deepEqual(fake.calls.downloadAudio, []);
  assert.deepEqual(fake.calls.downloadVideo, []);
  assert.deepEqual(fake.calls.videoStatus, []);
  assert.deepEqual(fake.calls.audioStatus, []);
  assert.ok(queue.getRecentJobs().every((job) => job.attempts === 2));
});

test('active download blocks another media claim but not periodic work', async () => {
  const download = deferred();
  const second = deferred();
  let shortsPolls = 0;
  const fake = createFakeDependencies({
    downloadVideo: () => download.promise,
    async downloadAudio() {
      second.resolve();
      return 1;
    },
    getRssChannels: () => [{ id: 1, youtubeChannelId: 'UCXuqSBlHAE6Xw-yeJA0Tunw' }],
    shortsCleanerEnabled: () => true,
    async fetchShortsFeed() {
      shortsPolls++;
      return [];
    },
  });
  fake.queue.push(job(10, 'download_video', { youtubeId: 'active00002' }));
  fake.queue.push(job(11, 'download_audio', { youtubeId: 'active00003' }));
  fake.queue.push(
    job(12, 'crawl_channel', { channelId: 1, url: 'https://youtube.com/@during-download' }),
  );
  const runtime = createWorkerRuntime(fake.dependencies);
  runtime.start();
  await Promise.all([runtime.startRssPoll(), runtime.startShortsPoll()]);
  assert.deepEqual(fake.calls.complete, [12]);
  for (const timer of fake.intervals) timer.handler();
  assert.equal(fake.queue.length, 1);
  assert.equal(fake.calls.fetchFeed.length, 2);
  assert.equal(shortsPolls, 2);
  assert.equal(fake.calls.checkDisk, 1);
  assert.equal(fake.calls.purgeExpired, 1);
  await writeFile(join(temporaryDirectory, 'videos/active00002.mp4'), 'video');
  await writeFile(join(temporaryDirectory, 'audio/active00003.m4a'), 'audio');
  download.resolve(1);
  await second.promise;
  await runtime.stop('SIGINT');
  assert.deepEqual(fake.calls.complete, [12, 10, 11]);
});

test('stop is idempotent, clears timers, awaits active work and blocks future starts', async () => {
  const download = deferred();
  const feed = deferred();
  const fake = createFakeDependencies({
    downloadVideo() {
      return download.promise;
    },
    getRssChannels() {
      return [
        {
          id: 1,
          youtubeChannelId: 'UC_ONE',
          autoDownloadVideo: false,
          autoDownloadAudio: false,
        },
      ];
    },
    fetchFeed(youtubeChannelId) {
      fake.calls.fetchFeed.push(youtubeChannelId);
      return feed.promise;
    },
  });
  fake.queue.push(job(9, 'download_video', { youtubeId: 'active00001' }));
  const runtime = createWorkerRuntime(fake.dependencies);
  runtime.start();
  await flushPromises();

  const firstStop = runtime.stop('SIGTERM');
  const secondStop = runtime.stop('SIGTERM');
  let stopped = false;
  firstStop.then(() => {
    stopped = true;
  });
  await flushPromises();

  assert.equal(firstStop, secondStop);
  assert.equal(stopped, false);
  assert.equal(
    fake.intervals.every((timer) => timer.cleared),
    true,
  );

  await writeFile(join(temporaryDirectory, 'videos/active00001.mp4'), 'video');
  download.resolve(10);
  feed.resolve([]);
  await firstStop;
  assert.equal(stopped, true);

  const takeCount = fake.calls.take;
  const fetchCount = fake.calls.fetchFeed.length;
  for (const timer of fake.intervals) timer.handler();
  runtime.start();
  assert.equal(await runtime.runNextJob('media'), false);
  assert.equal(runtime.startRssPoll(), undefined);
  await flushPromises();
  assert.equal(fake.calls.take, takeCount);
  assert.equal(fake.calls.fetchFeed.length, fetchCount);
});

test('another process cannot recover active jobs during work or shutdown', async (t) => {
  t.after(() => db.exec('DELETE FROM jobs'));
  const download = deferred();
  const youtubeId = 'locked00001';
  const fake = createFakeDependencies({ ...queue, downloadVideo: () => download.promise });
  const runtime = createWorkerRuntime(fake.dependencies);
  queue.enqueue('download_video', { youtubeId });
  runtime.start();
  const [active] = queue.getRecentJobs();
  assert.equal(active.status, 'processing');
  // An independent connection can still enqueue work on the application database.
  const alias = join(temporaryDirectory, 'alias.db');
  fs.symlinkSync(process.env.DB_PATH, alias);
  const { DatabaseSync } = await import('node:sqlite');
  const writer = new DatabaseSync(process.env.DB_PATH);
  try {
    writer.exec(`INSERT INTO jobs(type,payload) VALUES ('crawl_channel','{}')`);
  } finally {
    writer.close();
  }
  function rejectSecond(dbPath) {
    const result = spawnSync(process.execPath, ['src/worker.ts'], {
      env: { ...process.env, DB_PATH: dbPath, PATH: '/nonexistent' },
      encoding: 'utf8',
      timeout: 5000,
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /another worker is already running/);
    assert.doesNotMatch(result.stdout, /worker started/);
    assert.deepEqual(queue.getJobAdminById(active.id), active);
    assert.equal(queue.getRecentJobs()[0].status, 'pending');
  }
  try {
    rejectSecond(process.env.DB_PATH);
    const stopping = runtime.stop('SIGTERM');
    rejectSecond(alias);
    await writeFile(join(temporaryDirectory, `videos/${youtubeId}.mp4`), 'video');
    download.resolve(1);
    await stopping;
    assert.equal(queue.getJobAdminById(active.id).status, 'done');
    acquireWorkerLock(process.env.DB_PATH).close();
  } finally {
    download.resolve(1);
    await runtime.stop('test');
  }
});

test('failed startup recovery releases worker ownership', () => {
  const fake = createFakeDependencies({
    resetStale() {
      throw new Error('recovery failed');
    },
  });
  assert.throws(() => createWorkerRuntime(fake.dependencies).start(), /recovery failed/);
  assert.equal(fake.calls.take, 0);
  acquireWorkerLock(process.env.DB_PATH).close();
});

async function checkShutdown(signal) {
  const smokeDirectory = await mkdtemp(join(tmpdir(), 'vidium-worker-smoke-test-'));
  const mediaDirectory = join(smokeDirectory, 'media');
  await mkdir(mediaDirectory, { recursive: true });

  const child = spawn(process.execPath, ['src/worker.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: '3000',
      HOST: '127.0.0.1',
      DB_PATH: join(smokeDirectory, 'empty.db'),
      MEDIA_DIR: mediaDirectory,
      DISK_HIGH_WATERMARK: '0.8',
      DISK_LOW_WATERMARK: '0.6',
      YTDLP_PROXY: '',
      PROXY_STATUS_PATH: '',
      YTDLP_COOKIES: '',
      CRAWL_INITIAL: '1',
      INVITE_CODE: 'worker-smoke-test-secret',
      SESSION_MAX_AGE: '60000',
      DEFAULT_LANG: 'en',
      ASSET_MANIFEST_PATH: join(smokeDirectory, 'missing-asset-manifest.json'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });

  const started = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`worker did not start; stdout=${stdout}; stderr=${stderr}`));
    }, 5000);
    child.stdout.on('data', () => {
      if (!stdout.includes('worker started')) return;
      clearTimeout(timeout);
      resolve();
    });
    child.on('error', reject);
  });
  const closed = new Promise((resolve, reject) => {
    child.on('close', (code, signal) => resolve({ code, signal }));
    child.on('error', reject);
  });

  try {
    await started;
    const path = join(smokeDirectory, 'empty.db');
    assert.throws(() => acquireWorkerLock(path), /another worker is already running/);
    child.kill(signal);
    const result = await closed;
    acquireWorkerLock(path).close();
    if (signal === 'SIGKILL') {
      assert.deepEqual(result, { code: null, signal });
      return;
    }
    assert.deepEqual(result, { code: 0, signal: null });
    assert.ok(stdout.includes(`${signal} received; waiting for active work to finish`));
    assert.match(stdout, /worker stopped cleanly/);
    assert.equal(stderr, '');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await rm(smokeDirectory, { recursive: true, force: true });
  }
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  test(`production worker shuts down cleanly on ${signal}`, () => checkShutdown(signal));
}

test('SIGKILL releases the worker lock without removing the lock file', () =>
  checkShutdown('SIGKILL'));

test.after(async () => {
  db.close();
  await rm(temporaryDirectory, { recursive: true, force: true });
});
