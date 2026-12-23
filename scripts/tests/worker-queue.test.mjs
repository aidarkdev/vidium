import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { initializeJobs } from '../../src/queue/schema.ts';

const temporaryDirectory = await mkdtemp(join(tmpdir(), 'vidium-worker-queue-test-'));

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
  INVITE_CODE: 'worker-queue-test-secret',
  SESSION_MAX_AGE: '60000',
  DEFAULT_LANG: 'en',
  ASSET_MANIFEST_PATH: join(temporaryDirectory, 'missing-asset-manifest.json'),
});

const { db } = await import('../../src/lib/db.ts');
const {
  enqueue,
  createTake,
  claimSql,
  activeJobSql,
  requestMedia,
  complete,
  fail,
  resetStale,
  getRecentJobs,
  getJobAdminById,
} = await import('../../src/queue/repository.ts');
const { deleteJobById, deleteMedia, resetMedia } = await import('../../src/queue/admin.ts');
const { getRssChannels } = await import('../../src/catalog/channels.ts');

function jobs() {
  return db
    .prepare('SELECT id, type, payload, status, attempts, error FROM jobs ORDER BY id')
    .all();
}

function insertRawJob({
  type = 'download_video',
  payload = '{}',
  status = 'pending',
  attempts = 0,
  error = null,
}) {
  const result = db
    .prepare('INSERT INTO jobs (type, payload, status, attempts, error) VALUES (?, ?, ?, ?, ?)')
    .run(type, payload, status, attempts, error);
  return Number(result.lastInsertRowid);
}

test.beforeEach(() => {
  db.exec(`
    DELETE FROM jobs;
    DELETE FROM videos;
    DELETE FROM channels WHERE id != 1;
    DELETE FROM sqlite_sequence WHERE name IN ('jobs', 'channels');
  `);
});

test('stage 8 bootstrap adds limits once and preserves pause and pending retries', () => {
  db.exec(`DROP TABLE worker_limits;
    INSERT INTO jobs(type,payload,priority,attempts)
    VALUES ('download_video','{"youtubeId":"upgrade0001"}',10,2)`);
  const before = db.prepare('SELECT * FROM jobs').all();
  const bootstrap = () =>
    execFileSync(
      process.execPath,
      ['--input-type=module', '-e', "import { db } from './src/lib/db.ts'; db.close()"],
      { timeout: 5000 },
    );
  bootstrap();
  db.exec('INSERT INTO worker_limits VALUES (1,0,0,1)');
  const version = db.prepare('PRAGMA schema_version').get();
  bootstrap();
  assert.deepEqual(db.prepare('PRAGMA schema_version').get(), version);
  assert.deepEqual(db.prepare('SELECT * FROM jobs').all(), before);
  assert.equal(db.prepare('SELECT media_slots FROM worker_limits').get().media_slots, 0);
  assert.throws(() => db.exec('UPDATE worker_limits SET ytdlp_limit=0'), /CHECK/);
  db.exec('DELETE FROM worker_limits');
});

test('invalid JSON and out-of-range numeric resource keys cannot break the drain', () => {
  const media = createTake('media');
  for (const payload of ['{bad', '{"youtubeId":9223372036854775807}']) insertRawJob({ payload });
  enqueue('download_audio', { youtubeId: 'legit000001' });
  assert.equal(media().resource, null);
  assert.equal(media().resource, '9223372036854775807');
  assert.equal(media().resource, 'legit000001');
});

test('group claims use the ordered partial indexes on a large mixed queue', () => {
  db.exec(`
    WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i < 10000)
    INSERT INTO jobs(type,payload,priority)
      SELECT CASE WHEN i%2=0 THEN 'download_thumbnail' ELSE 'download_audio' END,
        json_object('youtubeId', printf('%011d',i)), CASE WHEN i%10=1 THEN 10 ELSE 0 END FROM ids;
    INSERT INTO jobs(type) VALUES ('crawl_channel');
    INSERT INTO jobs(type,payload,status)
      SELECT type,payload,'processing' FROM jobs WHERE id IN (1,2,3);
  `);
  function plan(sql) {
    return db
      .prepare(`EXPLAIN QUERY PLAN ${sql}`)
      .all()
      .map((row) => row.detail)
      .join('\n');
  }
  for (const upgraded of [false, true]) {
    if (upgraded)
      db.exec(
        `CREATE INDEX idx_jobs_sequential ON jobs(status,priority DESC,created_at,id) WHERE status='pending'`,
      );
    initializeJobs(db);
    const version = db.prepare('PRAGMA schema_version').get();
    initializeJobs(db);
    assert.deepEqual(db.prepare('PRAGMA schema_version').get(), version);
    assert.equal(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name='idx_jobs_sequential'").get(),
      undefined,
    );
    for (const group of ['catalog', 'media', 'thumbnail']) {
      for (const normalOnly of [false, true]) {
        const details = plan(claimSql(group, normalOnly));
        assert.match(details, new RegExp(`INDEX idx_jobs_${group} `));
        assert.doesNotMatch(details, /SCAN (jobs|running)|TEMP B-TREE/);
        if (group === 'media' || group === 'thumbnail')
          assert.match(details, /SEARCH running USING INDEX idx_jobs_status/);
      }
    }
    assert.match(plan(activeJobSql), /idx_jobs_active_youtube/);
  }
  const catalog = createTake('catalog');
  assert.equal(catalog().type, 'crawl_channel');
  assert.equal(catalog(), undefined);
  assert.equal(createTake('thumbnail')().id, 4);
  assert.equal(createTake('media')().id, 11);
  assert.equal(db.prepare(claimSql('media', true)).get().id, 5);
});

test('processing owns a resource across duplicate IDs, admin actions and retries', () => {
  const youtubeId = 'resource001';
  db.prepare("INSERT INTO videos(uid,youtube_id) VALUES ('a',?)").run(youtubeId);
  const media = createTake('media');
  const thumb = createTake('thumbnail');
  for (const type of [
    'download_video',
    'download_audio',
    'download_video',
    'download_thumbnail',
    'download_thumbnail',
  ])
    enqueue(type, { youtubeId });
  enqueue('download_audio', { youtubeId: 'resource002' });
  assert.equal(media().id, 1);
  assert.equal(media().id, 6);
  assert.equal(thumb().id, 4);
  assert.equal(thumb(), undefined);
  complete(4);
  assert.equal(media(), undefined);
  assert.equal(requestMedia(youtubeId, 'video'), 'downloading');
  assert.deepEqual(
    jobs()
      .slice(1, 3)
      .map((j) => [j.status, j.attempts]),
    [
      ['pending', 0],
      ['pending', 0],
    ],
  );
  assert.equal(resetMedia(youtubeId), 'processing');
  assert.equal(deleteMedia(youtubeId, 'files'), 'processing');
  assert.equal(deleteJobById(1), 'processing');
  assert.equal(deleteJobById(3).deleted, true);
  fail(1, 'retry');
  assert.equal(media().id, 1);
  assert.equal(media(), undefined);
  complete(1);
  assert.equal(media().id, 2);
  assert.equal(thumb().id, 5);
});

test('five high starts force one FIFO normal start per consumer, even after empty polls', () => {
  const media = createTake('media');
  const catalog = createTake('catalog');
  const high = db.prepare('INSERT INTO jobs(type,priority) VALUES (?,10)');
  for (let i = 0; i < 7; i++) high.run('download_audio');
  const normal = insertRawJob({ type: 'download_video' });
  db.exec("UPDATE jobs SET created_at='2026-01-01'");
  assert.deepEqual(
    Array.from({ length: 6 }, () => media().id),
    [1, 2, 3, 4, 5, normal],
  );
  assert.equal(media().id, 6);
  assert.equal(media().id, 7);
  for (let i = 0; i < 4; i++) {
    high.run('download_video');
    assert.equal(media().type, 'download_video');
  }
  assert.equal(media(), undefined);
  high.run('download_video');
  enqueue('download_audio', {});
  enqueue('crawl_channel', {});
  high.run('fetch_metadata');
  assert.equal(catalog().type, 'fetch_metadata');
  assert.equal(media().type, 'download_audio');
  assert.equal(media().type, 'download_video');
});

test('catalog retries metadata; cancelled Shorts do not consume high media starts', () => {
  const youtubeId = 'short000001';
  db.prepare("INSERT INTO videos(uid,youtube_id,short_marked_at) VALUES ('short',?,'2025')").run(
    youtubeId,
  );
  const payload = JSON.stringify({ youtubeId });
  const metadata = insertRawJob({ type: 'fetch_metadata', payload });
  insertRawJob({ payload });
  for (let i = 0; i < 6; i++) insertRawJob({});
  db.exec('UPDATE jobs SET priority=10');
  const normal = insertRawJob({ type: 'download_audio' });
  const claim = createTake('media');
  const catalog = createTake('catalog');
  assert.equal(catalog().id, metadata);
  assert.deepEqual(
    Array.from({ length: 6 }, () => claim().id),
    [3, 4, 5, 6, 7, normal],
  );
  assert.equal(getJobAdminById(2), undefined);
  fail(metadata, 'retry');
  assert.equal(getJobAdminById(metadata).status, 'pending');
  assert.equal(catalog().id, metadata);
});

test('priority survives retry and recovery; a newly marked Short cannot retry', () => {
  const youtubeId = 'retry000001';
  db.prepare("INSERT INTO videos(uid,youtube_id) VALUES ('retry',?)").run(youtubeId);
  enqueue('download_audio', {});
  requestMedia(youtubeId, 'video');
  const claim = createTake('media');
  const job = claim();
  assert.equal(job.type, 'download_video');
  fail(job.id, 'network');
  assert.equal(claim().id, job.id);
  resetStale();
  assert.equal(claim().id, job.id);
  db.exec("UPDATE videos SET short_marked_at='2025'");
  fail(job.id, 'network');
  assert.equal(getJobAdminById(job.id).status, 'failed');
  assert.equal(getJobAdminById(job.id).attempts, 2);
});

test('failed status write rolls back the new manual job', () => {
  db.exec(`INSERT INTO videos(uid,youtube_id) VALUES ('rollback','rollback001');
    CREATE TRIGGER reject_status BEFORE UPDATE OF audio_status ON videos
      BEGIN SELECT RAISE(ABORT,'write failed'); END;`);
  try {
    assert.throws(() => requestMedia('rollback001', 'audio'), /write failed/);
    assert.deepEqual(jobs(), []);
    assert.equal(db.prepare('SELECT audio_status FROM videos').get().audio_status, 'none');
  } finally {
    db.exec('DROP TRIGGER reject_status');
  }
});

test('failed retry status write rolls back the job outcome and error', () => {
  db.exec(`INSERT INTO videos(uid,youtube_id,audio_status) VALUES ('rollback','rollback001','downloading');
    CREATE TRIGGER reject_retry BEFORE UPDATE OF audio_status ON videos
      BEGIN SELECT RAISE(ABORT,'write failed'); END;`);
  try {
    enqueue('download_audio', { youtubeId: 'rollback001' });
    const job = createTake('media')();
    const before = jobs();
    assert.throws(() => fail(job.id, 'network', job.resource), /write failed/);
    assert.deepEqual(jobs(), before);
    assert.equal(db.prepare('SELECT audio_status FROM videos').get().audio_status, 'downloading');
  } finally {
    db.exec('DROP TRIGGER reject_retry');
  }
});

test('thumbnail and catalog failures cannot change media for the same ID', () => {
  const youtubeId = 'retry000001';
  db.exec(`INSERT INTO videos(uid,youtube_id,video_status,audio_status)
    VALUES ('retry','retry000001','downloading','downloading')`);
  for (const type of ['download_thumbnail', 'crawl_channel', 'fetch_metadata']) {
    const id = insertRawJob({
      type,
      payload: JSON.stringify({ youtubeId }),
      status: 'processing',
      attempts: 3,
    });
    fail(id, 'network', youtubeId);
    assert.equal(getJobAdminById(id).status, 'failed');
  }
  assert.deepEqual(
    { ...db.prepare('SELECT video_status, audio_status FROM videos').get() },
    {
      video_status: 'downloading',
      audio_status: 'downloading',
    },
  );
});

test('exhausted media yields to a pending duplicate and never clears published files', () => {
  const payload = JSON.stringify({ youtubeId: 'retry000001' });
  db.exec(
    `INSERT INTO videos(uid,youtube_id,video_status) VALUES ('retry','retry000001','downloading')`,
  );
  insertRawJob({ payload, attempts: 2 });
  insertRawJob({ payload, attempts: 2 });
  const claim = createTake('media');
  const first = claim();
  fail(first.id, 'network', first.resource);
  assert.equal(getJobAdminById(first.id).status, 'failed');
  assert.equal(db.prepare('SELECT video_status FROM videos').get().video_status, 'queued');
  const second = claim();
  db.exec("UPDATE videos SET video_status='ready'");
  fail(second.id, 'duration', second.resource);
  assert.equal(db.prepare('SELECT video_status FROM videos').get().video_status, 'ready');
});

for (const [group, type] of [
  ['catalog', 'crawl_channel'],
  ['media', 'download_audio'],
  ['thumbnail', 'download_thumbnail'],
]) {
  test(`${group} retries retain FIFO order, including equal timestamps`, () => {
    const claim = createTake(group);
    for (let i = 0; i < 3; i++) insertRawJob({ type });
    db.exec("UPDATE jobs SET created_at = CASE WHEN id=3 THEN '2026-08-15' ELSE '2026-08-16' END");
    const first = claim();
    assert.equal(first.id, 3);
    fail(first.id, 'retry');
    for (const id of [3, 1, 2]) {
      assert.equal(claim().id, id);
      complete(id);
    }
    assert.equal(claim(), undefined);
  });
}

test('media claim atomically marks the returned job processing and increments attempts', () => {
  enqueue('download_video', { youtubeId: 'atomic00001' });

  const job = createTake('media')();
  assert.ok(job);
  assert.deepEqual(
    { ...db.prepare('SELECT status, attempts FROM jobs WHERE id = ?').get(job.id) },
    { status: 'processing', attempts: 1 },
  );
});

test('complete marks a processing job done', () => {
  enqueue('download_audio', { youtubeId: 'complete001' });
  const job = createTake('media')();
  assert.ok(job);

  complete(job.id);

  assert.deepEqual(
    { ...db.prepare('SELECT status, attempts FROM jobs WHERE id = ?').get(job.id) },
    {
      status: 'done',
      attempts: 1,
    },
  );
});

test('fail retries twice with the latest error and fails on the third attempt', () => {
  db.exec("INSERT INTO videos(uid,youtube_id) VALUES ('retry','retry000001')");
  requestMedia('retry000001', 'video');
  const claim = createTake('media');

  const first = claim();
  assert.ok(first);
  fail(first.id, 'first error', first.resource);
  assert.deepEqual(
    { ...db.prepare('SELECT status, attempts, error FROM jobs WHERE id = ?').get(first.id) },
    {
      status: 'pending',
      attempts: 1,
      error: 'first error',
    },
  );

  const second = claim();
  assert.ok(second);
  fail(second.id, 'second error', second.resource);
  assert.deepEqual(
    { ...db.prepare('SELECT status, attempts, error FROM jobs WHERE id = ?').get(second.id) },
    { status: 'pending', attempts: 2, error: 'second error' },
  );

  const third = claim();
  assert.ok(third);
  fail(third.id, 'third error', third.resource);
  assert.equal(db.prepare('SELECT video_status FROM videos').get().video_status, 'none');
  assert.deepEqual(
    { ...db.prepare('SELECT status, attempts, error FROM jobs WHERE id = ?').get(third.id) },
    {
      status: 'failed',
      attempts: 3,
      error: 'third error',
    },
  );
});

test('resetStale resets only processing jobs and rolls back one interrupted attempt', () => {
  const interrupted = insertRawJob({ status: 'processing', attempts: 3 });
  const interruptedAtZero = insertRawJob({ status: 'processing', attempts: 0 });
  const pending = insertRawJob({ status: 'pending', attempts: 2 });
  const done = insertRawJob({ status: 'done', attempts: 2 });
  const failed = insertRawJob({ status: 'failed', attempts: 3 });

  resetStale();

  assert.deepEqual(
    db
      .prepare('SELECT id, status, attempts FROM jobs ORDER BY id')
      .all()
      .map((row) => ({ ...row })),
    [
      { id: interrupted, status: 'pending', attempts: 2 },
      { id: interruptedAtZero, status: 'pending', attempts: 0 },
      { id: pending, status: 'pending', attempts: 2 },
      { id: done, status: 'done', attempts: 2 },
      { id: failed, status: 'failed', attempts: 3 },
    ],
  );
});

test('deleteJobById removes only the requested job', () => {
  const target = insertRawJob({ payload: JSON.stringify({ youtubeId: 'target00001' }) });
  const other = insertRawJob({ payload: JSON.stringify({ youtubeId: 'other000001' }) });

  assert.deepEqual(deleteJobById(target), { deleted: true, resetStatus: null });
  assert.deepEqual(deleteJobById(target), { deleted: false, resetStatus: null });
  assert.deepEqual(
    jobs().map((job) => job.id),
    [other],
  );
});

test('video deletion removes every target type and ignores other or malformed payloads', () => {
  const target = 'target00001';
  for (const type of ['download_video', 'download_audio', 'download_thumbnail', 'crawl_channel']) {
    insertRawJob({ type, payload: JSON.stringify({ youtubeId: target }) });
  }
  const other = insertRawJob({ payload: JSON.stringify({ youtubeId: 'other000001' }) });
  const malformed = insertRawJob({ payload: '{malformed' });

  assert.equal(deleteMedia(target, 'video').jobsRemoved, 4);
  assert.deepEqual(
    jobs().map((job) => job.id),
    [other, malformed],
  );
});

test('reset removes only target video and audio jobs', () => {
  const target = 'target00001';
  db.prepare("INSERT INTO videos(uid,youtube_id) VALUES ('reset',?)").run(target);
  insertRawJob({ type: 'download_video', payload: JSON.stringify({ youtubeId: target }) });
  insertRawJob({ type: 'download_audio', payload: JSON.stringify({ youtubeId: target }) });
  const thumbnail = insertRawJob({
    type: 'download_thumbnail',
    payload: JSON.stringify({ youtubeId: target }),
  });
  const crawl = insertRawJob({
    type: 'crawl_channel',
    payload: JSON.stringify({ youtubeId: target }),
  });
  const other = insertRawJob({ payload: JSON.stringify({ youtubeId: 'other000001' }) });
  const malformed = insertRawJob({ payload: '{malformed' });

  assert.equal(resetMedia(target).jobsRemoved, 2);
  assert.deepEqual(
    jobs().map((job) => job.id),
    [thumbnail, crawl, other, malformed],
  );
});

test('a second connection cannot claim during deletion; a prior claim blocks deletion', (t) => {
  const worker = new DatabaseSync(process.env.DB_PATH);
  t.after(() => worker.close());
  worker.exec('PRAGMA busy_timeout=0');
  const claim = worker.prepare(claimSql('media', false));
  const id = insertRawJob({});
  let blocked = false;
  db.function('try_claim', () => {
    assert.throws(() => claim.get(), /locked/);
    blocked = true;
    return 0;
  });
  db.exec('CREATE TEMP TRIGGER race BEFORE DELETE ON jobs BEGIN SELECT try_claim(); END');
  try {
    assert.equal(deleteJobById(id).deleted, true);
    assert.equal(blocked, true);
    assert.equal(claim.get(), undefined);
    const next = insertRawJob({});
    assert.equal(claim.get().id, next);
    assert.equal(deleteJobById(next), 'processing');
    assert.equal(getJobAdminById(next).status, 'processing');
  } finally {
    db.exec('DROP TRIGGER race');
  }
});

test('deletion respects other active jobs, history and rollback on status failure', () => {
  const youtubeId = 'target00001';
  const payload = JSON.stringify({ youtubeId });
  db.prepare(`INSERT INTO videos(uid,youtube_id,video_status,audio_status)
    VALUES ('target',?,'queued','ready')`).run(youtubeId);
  const pending = insertRawJob({ payload });
  const duplicate = insertRawJob({ payload });
  assert.equal(deleteJobById(duplicate).resetStatus, null);
  const audio = insertRawJob({ type: 'download_audio', payload, status: 'failed' });
  assert.equal(deleteJobById(audio).resetStatus, null);
  const history = insertRawJob({ payload, status: 'done' });
  assert.equal(deleteJobById(history).resetStatus, null);
  db.exec(`CREATE TEMP TRIGGER reject_reset BEFORE UPDATE ON videos
    BEGIN SELECT RAISE(ABORT,'reset failed'); END`);
  try {
    assert.throws(() => deleteJobById(pending), /reset failed/);
    assert.equal(getJobAdminById(pending).status, 'pending');
  } finally {
    db.exec('DROP TRIGGER reject_reset');
  }
  assert.equal(createTake('media')().id, pending);
  assert.equal(deleteJobById(insertRawJob({ payload, status: 'failed' })).resetStatus, null);
  assert.deepEqual(
    { ...db.prepare('SELECT video_status,audio_status FROM videos').get() },
    { video_status: 'queued', audio_status: 'ready' },
  );
});

test('startup reconciles stale media independently, ignoring marked Shorts and ready files', () => {
  db.exec(`INSERT INTO videos(uid,youtube_id,video_status,audio_status,short_marked_at) VALUES
    ('one','target00001','downloading','queued',NULL),
    ('two','target00002','ready','downloading',NULL),
    ('short','target00003','downloading','queued','2026')`);
  insertRawJob({ payload: '{"youtubeId":"target00001"}', status: 'processing', attempts: 2 });
  resetStale();
  assert.deepEqual(
    db
      .prepare('SELECT video_status,audio_status FROM videos ORDER BY id')
      .all()
      .map((row) => [row.video_status, row.audio_status]),
    [
      ['queued', 'none'],
      ['ready', 'none'],
      ['downloading', 'queued'],
    ],
  );
  assert.equal(jobs().length, 1);
  assert.equal(jobs()[0].attempts, 1);
});

test('admin queue listing tolerates malformed JSON payloads', () => {
  const malformed = insertRawJob({
    type: 'download_thumbnail',
    payload: '{malformed',
    status: 'failed',
    attempts: 3,
    error: 'bad payload',
  });
  insertRawJob({ payload: JSON.stringify({ youtubeId: 'valid000001' }) });

  assert.deepEqual(getJobAdminById(malformed), {
    id: malformed,
    type: 'download_thumbnail',
    status: 'failed',
    attempts: 3,
    youtubeId: '',
    error: 'bad payload',
    createdAt: getJobAdminById(malformed).createdAt,
  });
  assert.deepEqual(
    getRecentJobs().map((job) => job.youtubeId),
    ['valid000001', ''],
  );
});

test('SQLite RSS selection returns only enabled channels with a YouTube channel id', () => {
  db.prepare(
    `INSERT INTO channels (name, url, youtube_channel_id, rss_enabled)
     VALUES (?, ?, ?, ?)`,
  ).run('enabled', 'https://example.test/enabled', 'UC_ENABLED', 1);
  db.prepare(
    `INSERT INTO channels (name, url, youtube_channel_id, rss_enabled)
     VALUES (?, ?, ?, ?)`,
  ).run('disabled', 'https://example.test/disabled', 'UC_DISABLED', 0);
  db.prepare(
    `INSERT INTO channels (name, url, youtube_channel_id, rss_enabled)
     VALUES (?, ?, ?, ?)`,
  ).run('missing-id', 'https://example.test/missing', '', 1);

  assert.deepEqual(
    getRssChannels().map((channel) => channel.youtubeChannelId),
    ['UC_ENABLED'],
  );
});

test.after(async () => {
  db.close();
  await rm(temporaryDirectory, { recursive: true, force: true });
});
