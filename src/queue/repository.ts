import type { MediaStatus } from '../catalog/video-types.ts';
import { db, immediate } from '../lib/db.ts';
import { isValidVideoId } from '../lib/validation.ts';
import { setAudioStatus, setVideoStatus, videoExists } from '../catalog/video-mutations.ts';
import { active, groups, jobYoutubeId, pendingWhere, youtubeIdSql } from './schema.ts';
import type { EnqueueArgs, Job, JobAdminRow, JobArgs, JobType, MetadataResult } from './types.ts';

const MAX_ATTEMPTS = 3;
const HIGH_START_LIMIT = 5;

// ── Statements ────────────────────────────────────────────────────────────────

const stmtEnqueue = db.prepare(`
  INSERT INTO jobs (type, payload, priority) VALUES (?, ?, ?)
`);
const stmtMedia = db.prepare(`SELECT video_status, audio_status FROM videos
  WHERE youtube_id = ? AND short_marked_at IS NULL`);
export const activeJobSql = `SELECT id, status FROM jobs
  WHERE ${active} AND type = ? AND ${jobYoutubeId} = ? ORDER BY status DESC LIMIT 1`;
const stmtActive = db.prepare(activeJobSql);
const stmtPromote = db.prepare(`UPDATE jobs SET priority = 10 WHERE id = ? AND status = 'pending'`);

const markedDownload = `type IN ('download_video', 'download_audio', 'download_thumbnail')
  AND EXISTS (
    SELECT 1 FROM videos
    WHERE youtube_id = ${jobYoutubeId}
      AND short_marked_at IS NOT NULL
  )`;
const stmtCancelPendingShorts = db.prepare(`
  DELETE FROM jobs WHERE status = 'pending' AND ${markedDownload}
`);

type Group = keyof typeof groups;

export function claimSql(group: Group, normalOnly: boolean): string {
  // One ID owns all media outputs, fragments, remux files and chapters.
  // The thumbnail namespace is independent. Only inspect the few running rows.
  const conflict =
    group === 'media' || group === 'thumbnail'
      ? `AND NOT EXISTS (SELECT 1 FROM jobs AS running INDEXED BY idx_jobs_status
         WHERE running.status = 'processing' AND ${groups[group]}
           AND ${jobYoutubeId} = ${youtubeIdSql('jobs.payload')})`
      : '';
  return `UPDATE jobs SET status = 'processing', attempts = attempts + 1 WHERE id = (
    SELECT id FROM jobs WHERE ${pendingWhere(groups[group])}
      ${conflict}
      ${normalOnly ? 'AND priority = 0' : ''}
      ORDER BY priority DESC, created_at, id LIMIT 1
  ) RETURNING id, type, payload, priority, (${markedDownload}) AS marked,
      CAST(${jobYoutubeId} AS TEXT) AS resource`;
}

const stmtComplete = db.prepare(`
  UPDATE jobs
  SET status = 'done'  WHERE id = ?
`);
const stmtMetadataStatus = db.prepare(`
  SELECT status, result FROM jobs WHERE id = ? AND type = 'fetch_metadata'
`);
const stmtCompleteMetadata = db.prepare(`
  UPDATE jobs SET status = 'done', result = ?, error = NULL
  WHERE id = ? AND type = 'fetch_metadata' AND status = 'processing'
`);

const stmtFail = db.prepare(`
  UPDATE jobs
  SET status = CASE WHEN attempts >= ${MAX_ATTEMPTS} OR (${markedDownload})
    THEN 'failed' ELSE 'pending' END, error = ?
  WHERE id = ?
  RETURNING status, type, ${jobYoutubeId} = ? AS matches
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
// Only the consumer may discard a marked download it just claimed.
const stmtDiscardShort = db.prepare(`DELETE FROM jobs WHERE id = ? AND status = 'processing'`);

function insertJob(priority: 0 | 10, ...[type, payload]: JobArgs) {
  return stmtEnqueue.run(type, JSON.stringify(payload), priority).lastInsertRowid;
}

// ── Public API ────────────────────────────────────────────────────────────────

export function enqueue(...args: EnqueueArgs): void {
  insertJob(0, ...args);
}

export function requestMetadata(youtubeId: string) {
  return immediate(() => {
    if (videoExists(youtubeId)) return { status: 'exists' } as const;
    const job = stmtActive.get('fetch_metadata', youtubeId);
    const jobId = Number(job?.id ?? insertJob(10, 'fetch_metadata', { youtubeId }));
    return { status: 'queued', youtubeId, jobId } as const;
  });
}

export function metadataStatus(jobId: number) {
  const job = stmtMetadataStatus.get(jobId);
  if (!job) return undefined;
  if (job.status === 'failed') return { status: 'failed', error: 'metadata_failed' };
  if (job.status === 'done') return { status: 'done', result: job.result };
  return { status: job.status };
}

export function completeMetadata(jobId: number, result: MetadataResult): void {
  if (!stmtCompleteMetadata.run(result, jobId).changes) throw new Error('metadata job not active');
}

export function isMediaReady(youtubeId: string, kind: 'video' | 'audio'): boolean {
  return stmtMedia.get(youtubeId)?.[`${kind}_status`] === 'ready';
}

export function requestMedia(youtubeId: string, kind: 'video' | 'audio'): MediaStatus | undefined {
  return immediate(() => {
    const video = stmtMedia.get(youtubeId);
    if (!video) return undefined;
    const status = video[`${kind}_status`];
    if (status === 'ready') return status;
    const type = `download_${kind}` as const;
    const job = stmtActive.get(type, youtubeId);
    if (job?.status === 'pending') stmtPromote.run(job.id);
    // Only the worker can change the stored status while it owns the job.
    if (job?.status === 'processing') return 'downloading';
    // Repair legacy queued/downloading rows without a job, or a pending retry.
    if (!job) insertJob(10, type, { youtubeId });
    if (status !== 'queued') {
      const setStatus = kind === 'video' ? setVideoStatus : setAudioStatus;
      setStatus(youtubeId, 'queued');
    }
    return 'queued';
  });
}

// Each consumer owns its streak. Empty polls and cancelled Shorts do not count as starts.
export function createTake(group: Group) {
  const next = db.prepare(claimSql(group, false));
  const normal = db.prepare(claimSql(group, true));
  let highStarts = 0;
  return (): Job | undefined => {
    while (true) {
      const preferred = highStarts >= HIGH_START_LIMIT ? normal.get() : undefined;
      const row = (preferred ?? next.get()) as
        | (Job & { marked: number; priority: number; resource: unknown })
        | undefined;
      if (!row) return undefined;
      if (row.marked) {
        stmtDiscardShort.run(row.id);
        continue;
      }
      highStarts = row.priority === 0 ? 0 : Math.min(highStarts + 1, HIGH_START_LIMIT);
      const job = { id: row.id, type: row.type, payload: row.payload };
      // SQLite and JSON.parse disagree on duplicate keys. Never write under
      // a different ID from the one protected by the claim.
      if (group === 'media' || group === 'thumbnail') {
        return { ...job, resource: row.resource };
      }
      return job;
    }
  };
}

export const take = createTake('sequential');

export function cancelPendingShorts(): void {
  stmtCancelPendingShorts.run();
}

export function complete(id: number): void {
  stmtComplete.run(id);
}

export function fail(id: number, error: string, resource: unknown): void {
  immediate(() => {
    const key = isValidVideoId(resource) ? resource : null;
    const job = stmtFail.get(error, id, key);
    if (!key || !job?.matches || (job.type !== 'download_video' && job.type !== 'download_audio'))
      return;

    const video = stmtMedia.get(key);
    const isVideo = job.type === 'download_video';
    if (!video || video[isVideo ? 'video_status' : 'audio_status'] === 'ready') return;

    // A duplicate pending job can still own the next attempt after this one fails.
    const activeJob = job.status === 'pending' ? job : stmtActive.get(job.type, key);
    if (activeJob?.status === 'processing') return;
    const setStatus = isVideo ? setVideoStatus : setAudioStatus;
    setStatus(key, activeJob ? 'queued' : 'none');
  });
}

export function resetStale(): void {
  immediate(() => {
    stmtResetStale.run();
    // At worker startup no downloads are running. Restore the UI from actual jobs
    // without scheduling unsolicited downloads for abandoned legacy statuses.
    // Unary + removes SQLite's TEXT affinity so both keys of idx_jobs_active_youtube
    // can be used for the JSON expression lookup.
    for (const kind of ['video', 'audio']) {
      db.exec(`UPDATE videos SET ${kind}_status = CASE WHEN EXISTS (
        SELECT 1 FROM jobs WHERE ${active} AND type = 'download_${kind}'
          AND ${jobYoutubeId} = +videos.youtube_id
      ) THEN 'queued' ELSE 'none' END
      WHERE short_marked_at IS NULL AND ${kind}_status IN ('queued','downloading')`);
    }
  });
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
