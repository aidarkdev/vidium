import type { DatabaseSync } from 'node:sqlite';
import type { JobGroup } from './types.ts';

// Keep partial-index predicates identical to the claim queries.
export const groups = {
  sequential: '',
  catalog: "type IN ('crawl_channel', 'fetch_metadata')",
  media: "type IN ('download_video', 'download_audio')",
  thumbnail: "type = 'download_thumbnail'",
} satisfies Record<JobGroup | 'sequential', string>;

export function pendingWhere(predicate: string): string {
  return predicate ? `status = 'pending' AND ${predicate}` : `status = 'pending'`;
}

export function youtubeIdSql(payload: 'payload' | 'jobs.payload') {
  return `CASE WHEN json_valid(${payload}) THEN json_extract(${payload}, '$.youtubeId') END`;
}
export const jobYoutubeId = youtubeIdSql('payload');
export const active = `status IN ('pending', 'processing')`;

const createJobs = `
  CREATE TABLE IF NOT EXISTS jobs (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    type       TEXT NOT NULL CHECK(type IN (
      'download_video','download_audio','download_thumbnail','crawl_channel','fetch_metadata'
    )),
    payload    TEXT NOT NULL DEFAULT '{}',
    status     TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processing','done','failed')),
    attempts   INTEGER NOT NULL DEFAULT 0,
    error      TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')),
    priority   INTEGER NOT NULL DEFAULT 0 CHECK(priority IN (0, 10)),
    result     TEXT CHECK(result IN ('added', 'exists'))
  );
`;

export function initializeJobs(db: DatabaseSync): void {
  // Both services bootstrap SQLite. Inspect the schema only after acquiring the writer lock.
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(createJobs);
    if (!db.prepare("SELECT 1 FROM pragma_table_info('jobs') WHERE name = 'priority'").get()) {
      db.exec(`
        ALTER TABLE jobs RENAME TO jobs_legacy;
        ${createJobs}
        INSERT INTO jobs (id, type, payload, status, attempts, error, created_at)
          SELECT id, type, payload, status, attempts, error, created_at FROM jobs_legacy;
        -- Deleted jobs may have had higher IDs than any remaining row.
        UPDATE sqlite_sequence SET seq = max(seq, coalesce(
          (SELECT seq FROM sqlite_sequence WHERE name = 'jobs_legacy'), 0
        )) WHERE name = 'jobs';
        DROP TABLE jobs_legacy;
      `);
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_jobs_active_youtube ON jobs(type, ${jobYoutubeId})
        WHERE ${active};
    `);
    // Stage 8.2 excluded metadata from this index. IF NOT EXISTS alone would keep it.
    if (
      db
        .prepare(`SELECT 1 FROM sqlite_schema WHERE name='idx_jobs_sequential'
      AND sql LIKE '%fetch_metadata%'`)
        .get()
    ) {
      db.exec('DROP INDEX idx_jobs_sequential');
    }
    for (const [group, predicate] of Object.entries(groups)) {
      db.exec(`CREATE INDEX IF NOT EXISTS idx_jobs_${group}
        ON jobs(status, priority DESC, created_at, id)
        WHERE ${pendingWhere(predicate)}`);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
