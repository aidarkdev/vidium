import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const dir = await mkdtemp(join(tmpdir(), 'vidium-shorts-test-'));
Object.assign(process.env, {
  PORT: '3000',
  HOST: '127.0.0.1',
  DB_PATH: join(dir, 'db.sqlite'),
  MEDIA_DIR: join(dir, 'media'),
  INVITE_CODE: 'shorts-test-secret',
  DEFAULT_LANG: 'en',
  ASSET_MANIFEST_PATH: join(dir, 'missing.json'),
  DISK_HIGH_WATERMARK: '0.8',
  DISK_LOW_WATERMARK: '0.6',
  YTDLP_PROXY: '',
  PROXY_STATUS_PATH: '',
  YTDLP_COOKIES: '',
  CRAWL_INITIAL: '5',
  SESSION_MAX_AGE: '60000',
});
const { db } = await import('../../src/lib/db.ts');
const { insertVideos } = await import('../../src/catalog/video-mutations.ts');
const { getVideoByUid } = await import('../../src/catalog/video.ts');
const { loadFeedPage } = await import('../../src/catalog/feed.ts');
const { enqueue, resetStale, cancelPendingShorts } = await import('../../src/queue/repository.ts');
const {
  shortsCleanerEnabled,
  setShortsCleanerEnabled,
  markShorts,
  prepareShortCleanup,
  removeShortFiles,
  finishShortCleanup,
} = await import('../../src/lib/shorts-cleaner.ts');
const { fetchShortsFeed } = await import('../../src/infrastructure/rss.ts');

test.after(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true });
});

const channelId = 'UCXuqSBlHAE6Xw-yeJA0Tunw';
const playlistId = `UUSH${channelId.slice(2)}`;
const shortId = 'short000001';
const regularId = 'other000001';
const xml = (entries) => `<?xml version="1.0"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom">
<id>yt:playlist:${playlistId}</id><yt:playlistId>${playlistId}</yt:playlistId>
<yt:channelId>${channelId}</yt:channelId>${entries}</feed>`;
const entry = (id) => `<entry><id>yt:video:${id}</id><yt:videoId>${id}</yt:videoId>
<yt:channelId>${channelId}</yt:channelId></entry>`;

test('the setting and first marker survive bootstrap restart', () => {
  const path = join(dir, 'upgraded.sqlite');
  const old = new DatabaseSync(path);
  old.exec(
    db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'channels'").get()
      .sql,
  );
  const schema = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'videos'")
    .get().sql;
  old.exec(schema);
  old.exec("INSERT INTO videos (youtube_id, uid) VALUES ('legacy00001', 'legacyuid00000001')");
  old.close();
  const env = { ...process.env, DB_PATH: path };
  const bootstrap = () =>
    spawnSync(
      process.execPath,
      ['--input-type=module', '-e', "const { db } = await import('./src/lib/db.ts'); db.close();"],
      {
        env,
        cwd: process.cwd(),
        encoding: 'utf8',
      },
    );
  assert.equal(bootstrap().status, 0);
  const migrated = new DatabaseSync(path);
  assert.equal(migrated.prepare('SELECT short_marked_at FROM videos').get().short_marked_at, null);
  assert.equal(migrated.prepare('SELECT enabled FROM shorts_cleaner').get().enabled, 0);
  migrated.exec(
    "UPDATE videos SET short_marked_at = '2000-01-01T00:00:00Z'; UPDATE shorts_cleaner SET enabled = 1",
  );
  migrated.close();
  assert.equal(bootstrap().status, 0);
  const reopened = new DatabaseSync(path);
  assert.equal(
    reopened.prepare('SELECT short_marked_at FROM videos').get().short_marked_at,
    '2000-01-01T00:00:00Z',
  );
  assert.equal(reopened.prepare('SELECT enabled FROM shorts_cleaner').get().enabled, 1);
  reopened.close();
});

test('Shorts feed requires matching identity and wholly valid entries', async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      assert.equal(url, `https://www.youtube.com/feeds/videos.xml?playlist_id=${playlistId}`);
      return new Response(xml(entry(shortId)));
    };
    assert.deepEqual(await fetchShortsFeed(channelId), [shortId]);
    for (const bad of [
      xml(entry('invalid')),
      xml(entry(shortId)).replace(playlistId, 'wrong'),
      xml(entry(shortId)).replace('</entry>', '</feed>'),
      xml(entry(shortId)).replace(
        `<yt:channelId>${channelId}</yt:channelId></entry>`,
        '<yt:channelId>other</yt:channelId></entry>',
      ),
    ]) {
      globalThis.fetch = async () => new Response(bad);
      await assert.rejects(fetchShortsFeed(channelId));
    }
    globalThis.fetch = async () => new Response('unavailable', { status: 503 });
    await assert.rejects(fetchShortsFeed(channelId));
    globalThis.fetch = async () => new Response('missing', { status: 404 });
    await assert.rejects(fetchShortsFeed(channelId));
    globalThis.fetch = async () => {
      throw new DOMException('timed out', 'TimeoutError');
    };
    await assert.rejects(fetchShortsFeed(channelId), { name: 'TimeoutError' });
    await assert.rejects(fetchShortsFeed('invalid'));
  } finally {
    globalThis.fetch = original;
  }
});

test('default off, durable marks, pending-only cancellation and exact file cleanup', async () => {
  assert.equal(shortsCleanerEnabled(), false);
  db.prepare(
    "INSERT INTO channels (id, name, url, youtube_channel_id, guest_visible) VALUES (2, 'test', 'test', ?, 1)",
  ).run(channelId);
  insertVideos(
    [
      { youtubeId: shortId, title: 'short', date: '2026-01-01' },
      { youtubeId: regularId, title: 'regular', date: '2026-01-02' },
    ],
    2,
    'channel',
  );
  insertVideos([{ youtubeId: 'manual00001', title: 'manual', date: '2026-01-01' }], 2, 'manual');
  const uid = db.prepare('SELECT uid FROM videos WHERE youtube_id = ?').get(shortId).uid;
  enqueue('download_video', { youtubeId: shortId });
  enqueue('download_audio', { youtubeId: shortId });
  enqueue('download_thumbnail', { youtubeId: shortId });
  enqueue('download_video', { youtubeId: regularId });
  markShorts(2, [shortId]);
  const marker = db.prepare('SELECT short_marked_at FROM videos WHERE youtube_id = ?');
  assert.equal(marker.get(shortId).short_marked_at, null);
  setShortsCleanerEnabled(true);
  markShorts(2, [shortId, 'manual00001']);
  assert.deepEqual(prepareShortCleanup(), new Set([shortId]));
  assert.match(marker.get(shortId).short_marked_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.equal(marker.get('manual00001').short_marked_at, null);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'pending'").get().n, 1);
  assert.equal(getVideoByUid(uid), undefined);
  const feed = loadFeedPage('user', { page: 1, channelId: 0, tag: 'all' });
  assert.equal(feed.total, 2);
  assert.equal(feed.cards.length, 2);
  assert.ok(feed.cards.every((card) => card.uid !== uid));
  db.prepare(
    "UPDATE videos SET video_status = 'ready', audio_status = 'ready' WHERE youtube_id = ?",
  ).run(shortId);
  const videoDir = join(dir, 'media', 'videos');
  const audioDir = join(dir, 'media', 'audio');
  const thumbDir = join(dir, 'media', 'thumbs');
  const cinemaDir = join(dir, 'media', 'cinema');
  await mkdir(cinemaDir, { recursive: true });
  await writeFile(join(cinemaDir, `${shortId}.mp4`), 'film');
  for (const folder of [videoDir, audioDir, thumbDir]) await mkdir(folder, { recursive: true });
  await writeFile(join(videoDir, `${shortId}.mp4`), 'short');
  await writeFile(join(videoDir, `${regularId}.mp4`), 'regular');
  await writeFile(join(audioDir, `${shortId}.m4a.remux`), 'temporary');
  await writeFile(join(thumbDir, `${shortId}.jpg.part`), 'temporary');
  db.prepare("INSERT INTO jobs (type,payload,status) VALUES ('download_video',?,'processing')").run(
    JSON.stringify({ youtubeId: shortId }),
  );
  for (const status of ['done', 'failed']) {
    db.prepare('INSERT INTO jobs (type,payload,status) VALUES (?, ?, ?)').run(
      'download_audio',
      JSON.stringify({ youtubeId: shortId }),
      status,
    );
  }
  assert.equal(prepareShortCleanup().size, 0);
  assert.equal(await readFile(join(videoDir, `${shortId}.mp4`), 'utf8'), 'short');
  resetStale();
  cancelPendingShorts();
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'pending'").get().n, 1);
  assert.deepEqual(prepareShortCleanup(), new Set([shortId]));
  await mkdir(join(videoDir, `${shortId}.blocked`));
  const errors = [];
  finishShortCleanup(
    await removeShortFiles(
      join(dir, 'media'),
      prepareShortCleanup(),
      shortsCleanerEnabled,
      (...args) => errors.push(args),
    ),
  );
  assert.equal(errors.length, 1);
  assert.equal(
    db.prepare('SELECT video_status FROM videos WHERE uid = ?').get(uid).video_status,
    'ready',
  );
  await rm(join(videoDir, `${shortId}.blocked`), { recursive: true });
  finishShortCleanup(await removeShortFiles(join(dir, 'media'), prepareShortCleanup()));
  for (const folder of [videoDir, audioDir, thumbDir]) {
    assert.equal(
      (await readdir(folder)).some((file) => file.startsWith(`${shortId}.`)),
      false,
    );
  }
  assert.equal(await readFile(join(videoDir, `${regularId}.mp4`), 'utf8'), 'regular');
  assert.equal(await readFile(join(cinemaDir, `${shortId}.mp4`), 'utf8'), 'film');
  assert.equal(
    db.prepare('SELECT video_status FROM videos WHERE uid = ?').get(uid).video_status,
    'none',
  );
  assert.ok(marker.get(shortId).short_marked_at);
  insertVideos([{ youtubeId: shortId, title: 'rediscovered', date: '2026-02-01' }], 2, 'channel');
  assert.equal(getVideoByUid(uid), undefined);
  setShortsCleanerEnabled(false);
  markShorts(2, [regularId]);
  assert.equal(marker.get(regularId).short_marked_at, null);
});

test('cleanup age starts at first classification, independent of publication and later RSS hits', async () => {
  const id = 'old00000001';
  insertVideos([{ youtubeId: id, title: 'old', date: '2001-01-01' }], 1, 'channel');
  setShortsCleanerEnabled(true);
  markShorts(1, [id]);
  assert.ok(prepareShortCleanup().has(id));
  const age = db.prepare(
    `UPDATE videos SET short_marked_at = strftime('%Y-%m-%dT%H:%M:%SZ','now', ?) WHERE youtube_id = ? RETURNING uid, short_marked_at`,
  );
  age.get('-335 hours', id);
  assert.ok(prepareShortCleanup().has(id));
  const expired = age.get('-337 hours', id);
  markShorts(1, [id]);
  assert.equal(
    db.prepare('SELECT short_marked_at FROM videos WHERE uid = ?').get(expired.uid).short_marked_at,
    expired.short_marked_at,
  );
  assert.equal(getVideoByUid(expired.uid), undefined);
  assert.equal(prepareShortCleanup().has(id), false);
  enqueue('download_thumbnail', { youtubeId: id });
  cancelPendingShorts();
  assert.equal(
    db.prepare("SELECT 1 FROM jobs WHERE json_extract(payload, '$.youtubeId') = ?").get(id),
    undefined,
  );
  setShortsCleanerEnabled(false);
});

test('one scan per directory for 1000 IDs, exact matches and isolated deletion failures', async () => {
  const media = join(dir, 'batch');
  const ids = new Set(Array.from({ length: 1000 }, (_, n) => `batch${String(n).padStart(6, '0')}`));
  const [first, blocked, active] = ids;
  const folders = ['videos', 'audio', 'thumbs'].map((name) => join(media, name));
  for (const folder of folders) await mkdir(folder, { recursive: true });
  const reads = [];
  const scan = (path) => {
    reads.push(path);
    return readdir(path);
  };
  const errors = [];
  const clean = (candidates) =>
    removeShortFiles(
      media,
      candidates,
      () => true,
      (...args) => errors.push(args),
      undefined,
      scan,
    );
  await clean(new Set());
  assert.equal(reads.length, 0);
  await mkdir(join(folders[0], `${blocked}.mp4`));
  await writeFile(join(folders[0], `${first}x.mp4`), 'keep');
  await writeFile(join(folders[1], `${first}.f140.m4a.part`), 'remove');
  await writeFile(join(folders[2], `${active}.jpg.part`), 'keep');
  db.prepare(
    "INSERT INTO jobs (type,payload,status) VALUES ('download_thumbnail',?,'processing')",
  ).run(JSON.stringify({ youtubeId: active }));
  const cleaned = await clean(ids);
  assert.deepEqual(reads, folders);
  assert.equal(errors.length, 1);
  assert.equal(cleaned.size, 998);
  assert.ok(!cleaned.has(blocked) && !cleaned.has(active));
  assert.equal(await readFile(join(folders[0], `${first}x.mp4`), 'utf8'), 'keep');
  assert.deepEqual(await readdir(folders[1]), []);
  assert.equal(await readFile(join(folders[2], `${active}.jpg.part`), 'utf8'), 'keep');
});

test('a download that becomes active during directory reading prevents unlink and reset', async () => {
  const media = join(dir, 'active-during-scan');
  const videos = join(media, 'videos');
  await mkdir(videos, { recursive: true });
  const file = join(videos, `${shortId}.mp4.part`);
  await writeFile(file, 'keep');
  const active = new Set();
  const cleaned = await removeShortFiles(
    media,
    new Set([shortId]),
    () => true,
    assert.fail,
    (id) => active.has(id),
    async (path) => {
      const files = await readdir(path);
      active.add(shortId);
      return files;
    },
  );
  assert.equal(cleaned.size, 0);
  assert.equal(await readFile(file, 'utf8'), 'keep');
});

test('pausing during a scan prevents unlink and status completion', async () => {
  const media = join(dir, 'pause');
  const videos = join(media, 'videos');
  await mkdir(videos, { recursive: true });
  const file = join(videos, `${shortId}.mp4`);
  await writeFile(file, 'keep');
  let enabled = true;
  const result = await removeShortFiles(
    media,
    new Set([shortId]),
    () => enabled,
    assert.fail,
    undefined,
    async (path) => {
      enabled = false;
      return readdir(path);
    },
  );
  assert.equal(result.size, 0);
  assert.equal(await readFile(file, 'utf8'), 'keep');
});
