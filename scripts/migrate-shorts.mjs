// Run once as vidium with the server and worker stopped, before deploying the new code.
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const path = process.env.DB_PATH;
assert(path && statSync(path).isFile(), 'DB_PATH must point to the existing database');
process.umask(0o077);
const db = new DatabaseSync(path);
const backup = `${path}.before-shorts-${Date.now()}`;
try {
  const before = db.prepare('SELECT count(*) AS total, sum(is_short) AS marked FROM videos').get();
  db.prepare('VACUUM INTO ?').run(backup);
  console.log(`Backup: ${backup}`);
  db.exec('BEGIN IMMEDIATE');
  db.exec(`
    ALTER TABLE videos ADD COLUMN short_marked_at TEXT DEFAULT NULL;
    UPDATE videos SET short_marked_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE is_short = 1;
  `);
  const indexes = db
    .prepare(
      "SELECT name, sql FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'videos' AND sql IS NOT NULL",
    )
    .all();
  for (const { name, sql } of indexes) {
    if (!/\bis_short\b/i.test(sql.slice(sql.indexOf('(')))) continue;
    assert(!/^CREATE UNIQUE/i.test(sql), `Review unexpected unique index: ${name}`);
    db.exec(`DROP INDEX "${name.replaceAll('"', '""')}"`);
  }
  db.exec(`
    ALTER TABLE videos DROP COLUMN is_short;
    CREATE INDEX idx_videos_short_cleanup ON videos(short_marked_at, youtube_id)
      WHERE source_type = 'channel' AND short_marked_at IS NOT NULL;
  `);
  const after = db
    .prepare('SELECT count(*) AS total, count(short_marked_at) AS marked FROM videos')
    .get();
  assert.equal(after.total, before.total);
  assert.equal(after.marked, before.marked ?? 0);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined);
  db.exec('COMMIT');
  console.log(`Verified ${after.marked} Shorts in ${after.total} videos`);
} finally {
  if (db.isTransaction) db.exec('ROLLBACK');
  db.close();
}
