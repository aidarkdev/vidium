/**
 * queue.ts — job queue backed by the SQLite jobs table.
 *
 * Server calls enqueue(). Worker calls take(), then complete() or fail().
 * On worker startup, resetStale() resets any stuck 'processing' jobs back to 'pending'.
 * Failed jobs are retried up to MAX_ATTEMPTS times before being marked 'failed'.
 */

import { db } from './db.ts';

const MAX_ATTEMPTS = 3;

// ── Types ─────────────────────────────────────────────────────────────────────

export type JobType = 'download_video' | 'download_audio' | 'download_thumbnail' | 'crawl_channel';

export interface Job {
  id: number;
  type: JobType;
  payload: string; // JSON string
}

export interface JobAdminRow {
  id: number;
  type: JobType;
  status: 'pending' | 'processing' | 'done' | 'failed';
  attempts: number;
  youtubeId: string;
  error: string;
  createdAt: string;
}

// ── Statements ────────────────────────────────────────────────────────────────

const stmtEnqueue = db.prepare(`
  INSERT INTO jobs (type, payload) VALUES (?, ?)
`);

const markedDownload = `type IN ('download_video', 'download_audio', 'download_thumbnail')
  AND EXISTS (
    SELECT 1 FROM videos
    WHERE youtube_id = CASE WHEN json_valid(payload) THEN json_extract(payload, '$.youtubeId') END
      AND short_marked_at IS NOT NULL
  )`;
const stmtCancelPendingShorts = db.prepare(`
  DELETE FROM jobs WHERE status = 'pending' AND ${markedDownload}
`);

const stmtTake = db.prepare(`
  UPDATE jobs
  SET status = 'processing', attempts = attempts + 1  WHERE id = (
    SELECT id FROM jobs WHERE status = 'pending' ORDER BY created_at ASC, id ASC LIMIT 1
  )
  RETURNING id, type, payload, (${markedDownload}) AS marked
`);

const stmtComplete = db.prepare(`
  UPDATE jobs
  SET status = 'done'  WHERE id = ?
`);

const stmtRetry = db.prepare(`
  UPDATE jobs
  SET status = CASE WHEN ${markedDownload} THEN 'failed' ELSE 'pending' END, error = ?
  WHERE id = ?
`);

const stmtFail = db.prepare(`
  UPDATE jobs
  SET status = 'failed', error = ?  WHERE id = ?
`);

const stmtGetAttempts = db.prepare(`
  SELECT attempts FROM jobs WHERE id = ?
`);

const stmtResetStale = db.prepare(`
  UPDATE jobs
  SET status = 'pending', attempts = MAX(0, attempts - 1)
  WHERE status = 'processing'
`);

const stmtGetRecentJobs = db.prepare(`
  SELECT id, type, status, attempts, payload, COALESCE(error, '') AS error, created_at
  FROM jobs
  ORDER BY id DESC
  LIMIT ?
`);
const stmtGetJobById = db.prepare(`
  SELECT id, type, status, attempts, payload, COALESCE(error, '') AS error, created_at
  FROM jobs
  WHERE id = ?
`);
const stmtDeleteJobById = db.prepare(`DELETE FROM jobs WHERE id = ?`);
const stmtDeleteJobsByYoutubeId = db.prepare(`
  DELETE FROM jobs
  WHERE CASE WHEN json_valid(payload) THEN json_extract(payload, '$.youtubeId') END = ?
`);
const stmtDeleteDownloadJobsByYoutubeId = db.prepare(`
  DELETE FROM jobs
  WHERE type IN ('download_video', 'download_audio')
    AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.youtubeId') END = ?
`);

// ── Public API ────────────────────────────────────────────────────────────────

export function enqueue(type: JobType, payload: Record<string, unknown>): void {
  stmtEnqueue.run(type, JSON.stringify(payload));
}

export function take(): Job | undefined {
  // A download can be queued after classification. Cancel it and keep draining FIFO.
  while (true) {
    const row = stmtTake.get() as (Job & { marked: number }) | undefined;
    if (!row) return undefined;
    if (!row.marked) return { id: row.id, type: row.type, payload: row.payload };
    deleteJobById(row.id);
  }
}

export function cancelPendingShorts(): void {
  stmtCancelPendingShorts.run();
}

export function complete(id: number): void {
  stmtComplete.run(id);
}

export function fail(id: number, error: string): void {
  const row = stmtGetAttempts.get(id) as { attempts: number } | undefined;
  const attempts = row?.attempts ?? MAX_ATTEMPTS;

  if (attempts < MAX_ATTEMPTS) {
    stmtRetry.run(error, id);
  } else {
    stmtFail.run(error, id);
  }
}

export function resetStale(): void {
  stmtResetStale.run();
}

type RawJobAdminRow = {
  id: number;
  type: JobType;
  status: 'pending' | 'processing' | 'done' | 'failed';
  attempts: number;
  payload: string;
  error: string;
  created_at: string;
};

function toJobAdminRow(r: RawJobAdminRow): JobAdminRow {
  let youtubeId = '';
  try {
    const payload = JSON.parse(r.payload) as { youtubeId?: unknown };
    if (typeof payload.youtubeId === 'string') youtubeId = payload.youtubeId;
  } catch {
    youtubeId = '';
  }
  return {
    id: r.id,
    type: r.type,
    status: r.status,
    attempts: r.attempts,
    youtubeId,
    error: r.error,
    createdAt: r.created_at,
  };
}

export function getRecentJobs(limit = 200): JobAdminRow[] {
  return (stmtGetRecentJobs.all(limit) as RawJobAdminRow[]).map(toJobAdminRow);
}

export function getJobAdminById(jobId: number): JobAdminRow | undefined {
  const row = stmtGetJobById.get(jobId) as RawJobAdminRow | undefined;
  return row ? toJobAdminRow(row) : undefined;
}

export function deleteJobById(jobId: number): boolean {
  const r = stmtDeleteJobById.run(jobId);
  return r.changes > 0;
}

export function deleteJobsByYoutubeId(youtubeId: string): number {
  const r = stmtDeleteJobsByYoutubeId.run(youtubeId);
  return r.changes;
}

export function deleteDownloadJobsByYoutubeId(youtubeId: string): number {
  const r = stmtDeleteDownloadJobsByYoutubeId.run(youtubeId);
  return r.changes;
}
