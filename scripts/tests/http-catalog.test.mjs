import assert from 'node:assert/strict';
import test from 'node:test';
import { createHttpHarness } from './http-test-helpers.mjs';

const h = await createHttpHarness('catalog');
const { addVideo } = await import('../../src/catalog/add-video.ts');
const { ingestVideos } = await import('../../src/catalog/ingestion.ts');
const { runChannelCrawl } = await import('../../src/catalog/crawler.ts');
const { pollRss } = await import('../../src/catalog/rss-reader.ts');
const channels = await import('../../src/lib/channel.ts');
const videos = await import('../../src/lib/video-mutations.ts');
const { enqueue } = await import('../../src/queue/repository.ts');

test.beforeEach(() => h.cleanDatabase());
test.after(() => h.close());

const dependencies = { ...channels, ...videos, enqueue, crawlInitial: 5 };

function jobs() {
  return h.db
    .prepare('SELECT type, payload FROM jobs ORDER BY id')
    .all()
    .map(({ type, payload }) => [type, JSON.parse(payload).youtubeId]);
}

test('manual, crawler and RSS share registration and only queue newly inserted IDs', async () => {
  const admin = h.seedUser({ role: 'admin' });
  const cookie = h.sessionCookie(admin).header;
  async function postVideo(youtubeId) {
    const response = await h.sameOrigin('/api/video', {
      method: 'POST',
      cookie,
      json: { url: `https://youtu.be/${youtubeId}` },
    });
    return h.readJson(response, 200);
  }

  const channel = h.seedChannel();
  const manual = { youtubeId: 'manual00001', title: 'Manual', date: '2026-01-01' };
  const crawled = { ...manual, youtubeId: 'crawl000001' };
  const rss = { ...manual, youtubeId: 'rss00000001' };
  assert.deepEqual(await postVideo(manual.youtubeId), {
    ok: true,
    status: 'added',
    youtubeId: manual.youtubeId,
  });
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
  const pending = addVideo(entry.youtubeId);
  await pollRss({ ...dependencies, fetchFeed: async () => [entry] }, () => false);
  assert.equal(await pending, 'exists');
  assert.deepEqual(jobs(), [['download_thumbnail', entry.youtubeId]]);
  assert.equal(h.db.prepare('SELECT channel_id FROM videos').get().channel_id, id);
});
