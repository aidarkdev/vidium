import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { initializeJobs } from '../../src/queue/schema.ts';

function legacy(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL CHECK(type IN ('download_video','download_audio','download_thumbnail','crawl_channel')),
      payload TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','done','failed')),
      attempts INTEGER NOT NULL DEFAULT 0, error TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-02-01'
    );
    CREATE INDEX idx_jobs_status ON jobs(status, created_at);
    INSERT INTO jobs(type,payload,status,attempts,error) VALUES
      ('download_audio','{bad','pending',1,'retry'),
      ('download_video','{"youtubeId":"example0001"}','processing',2,NULL),
      ('download_thumbnail','{}','failed',3,'error'),
      ('crawl_channel','{}','done',1,NULL);
    INSERT INTO jobs(id,type) VALUES (99,'crawl_channel');
    DELETE FROM jobs WHERE id=99;
  `);
  return db;
}

test('jobs upgrade preserves history, deleted high IDs, indexes and subsequent writes', (t) => {
  const db = legacy(t);
  const rows = db.prepare('SELECT * FROM jobs ORDER BY id').all();
  initializeJobs(db);
  assert.deepEqual(
    db
      .prepare('SELECT * FROM jobs ORDER BY id')
      .all()
      .map((row) => ({ ...row })),
    rows.map((row) => ({ ...row, priority: 0, result: null })),
  );
  assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='idx_jobs_status'").get());
  const insert = db.prepare("INSERT INTO jobs(type,priority,result,status) VALUES (?,10,?,'done')");
  assert.equal(insert.run('fetch_metadata', 'added').lastInsertRowid, 100);
  assert.throws(() => insert.run('fetch_metadata', 'bad'), /CHECK/);
  assert.throws(() => insert.run('unknown', null), /CHECK/);
  const version = db.prepare('PRAGMA schema_version').get();
  initializeJobs(db);
  assert.deepEqual(db.prepare('PRAGMA schema_version').get(), version);
  assert.equal(db.prepare('SELECT result FROM jobs WHERE id=100').get().result, 'added');
  assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
});

test('upgrade removes the 8.2 partial index without replacing other indexes or jobs', (t) => {
  const db = legacy(t);
  initializeJobs(db);
  const indexes = db.prepare(
    "SELECT * FROM sqlite_schema WHERE tbl_name='jobs' AND type='index' ORDER BY name",
  );
  const before = indexes.all();
  db.exec(`
    CREATE INDEX idx_jobs_sequential ON jobs(status,priority DESC,created_at,id)
    WHERE status='pending' AND type != 'fetch_metadata';
    INSERT INTO jobs(type,priority) VALUES ('fetch_metadata',10);`);
  const jobs = db.prepare('SELECT * FROM jobs ORDER BY id');
  const rows = jobs.all();
  initializeJobs(db);
  const version = db.prepare('PRAGMA schema_version').get();
  initializeJobs(db);
  assert.deepEqual(db.prepare('PRAGMA schema_version').get(), version);
  assert.deepEqual(indexes.all(), before);
  assert.deepEqual(jobs.all(), rows);
});

test('jobs upgrade keeps AUTOINCREMENT even after all jobs were removed', (t) => {
  const db = legacy(t);
  db.exec('DELETE FROM jobs');
  initializeJobs(db);
  assert.equal(
    db.prepare("INSERT INTO jobs(type) VALUES ('crawl_channel')").run().lastInsertRowid,
    100,
  );
});

test('a failed copy rolls back the table, sequence and indexes, then allows retry', (t) => {
  const db = legacy(t);
  db.exec(`PRAGMA ignore_check_constraints=ON;
    UPDATE jobs SET type='unexpected' WHERE id=1;
    PRAGMA ignore_check_constraints=OFF`);
  const before = db.prepare('SELECT * FROM jobs').all();
  assert.throws(() => initializeJobs(db), /CHECK/);
  assert.deepEqual(db.prepare('SELECT * FROM jobs').all(), before);
  assert.equal(db.prepare("SELECT seq FROM sqlite_sequence WHERE name='jobs'").get().seq, 99);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='idx_jobs_status'").get());
  db.exec("UPDATE jobs SET type='download_audio' WHERE id=1");
  initializeJobs(db);
  assert.equal(db.prepare('SELECT priority FROM jobs WHERE id=1').get().priority, 0);
});
