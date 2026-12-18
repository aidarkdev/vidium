import { db } from '../lib/db.ts';
import type { WorkerLimits } from '../worker-types.ts';
import { groups } from './schema.ts';

export const defaultLimits: WorkerLimits = { media_slots: 1, thumbnail_slots: 1, ytdlp_limit: 2 };

export function validLimits(value: unknown): value is WorkerLimits {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { media_slots, thumbnail_slots, ytdlp_limit } = value as WorkerLimits;
  return (
    Object.keys(value).length === 3 &&
    Number.isInteger(media_slots) &&
    media_slots >= 0 &&
    media_slots <= 3 &&
    Number.isInteger(thumbnail_slots) &&
    thumbnail_slots >= 0 &&
    thumbnail_slots <= 3 &&
    Number.isInteger(ytdlp_limit) &&
    ytdlp_limit >= 1 &&
    ytdlp_limit <= 4
  );
}

export function readLimits(): WorkerLimits {
  const row = db
    .prepare('SELECT media_slots, thumbnail_slots, ytdlp_limit FROM worker_limits WHERE id=1')
    .get();
  if (!row) return defaultLimits;
  if (!validLimits(row)) throw new Error('invalid worker settings');
  return row;
}

export function saveLimits(limits: WorkerLimits) {
  db.prepare(`INSERT INTO worker_limits(id, media_slots, thumbnail_slots, ytdlp_limit)
    VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET
    media_slots=excluded.media_slots, thumbnail_slots=excluded.thumbnail_slots,
    ytdlp_limit=excluded.ytdlp_limit`).run(
    limits.media_slots,
    limits.thumbnail_slots,
    limits.ytdlp_limit,
  );
}

export function workerStatus() {
  const processing = db
    .prepare(`SELECT
    count(*) FILTER (WHERE ${groups.catalog}) AS catalog,
    count(*) FILTER (WHERE ${groups.media}) AS media,
    count(*) FILTER (WHERE ${groups.thumbnail}) AS thumbnail
    FROM jobs WHERE status='processing'`)
    .get();
  return { limits: readLimits(), processing };
}
