import { db } from '../lib/db.ts';
import type { MediaStatus } from './video-types.ts';

export interface VideoStatusSummary {
  status: MediaStatus;
  videoCount: number;
  audioCount: number;
}

export interface VideoStatusRow {
  youtubeId: string;
  title: string;
  videoStatus: MediaStatus;
  audioStatus: MediaStatus;
  readyAt: string;
  createdAt: string;
}

export type DownloadedVideoRow = VideoStatusRow;

const stmtGetStatusSummary = db.prepare(`
  WITH s(status) AS (VALUES ('none'), ('queued'), ('downloading'), ('ready'), ('expired'))
  SELECT
    s.status AS status,
    (SELECT COUNT(*) FROM videos WHERE video_status = s.status) AS video_count,
    (SELECT COUNT(*) FROM videos WHERE audio_status = s.status) AS audio_count
  FROM s
`);
const stmtGetProblemStatusRows = db.prepare(`
  SELECT youtube_id, title, video_status, audio_status,
         COALESCE(ready_at, '') AS ready_at, created_at
  FROM videos
  WHERE video_status IN ('queued', 'downloading', 'expired')
     OR audio_status IN ('queued', 'downloading', 'expired')
  ORDER BY created_at DESC
  LIMIT ?
`);
const stmtGetDownloadedVideos = db.prepare(`
  SELECT youtube_id, title, video_status, audio_status,
         COALESCE(ready_at, '') AS ready_at, created_at
  FROM videos
  WHERE video_status = 'ready' OR audio_status = 'ready'
  ORDER BY COALESCE(ready_at, created_at) DESC
  LIMIT ?
`);

type RawVideoStatusSummary = {
  status: MediaStatus;
  video_count: number;
  audio_count: number;
};

type RawVideoStatusRow = {
  youtube_id: string;
  title: string;
  video_status: MediaStatus;
  audio_status: MediaStatus;
  ready_at: string;
  created_at: string;
};

export function getVideoStatusSummary(): VideoStatusSummary[] {
  return (stmtGetStatusSummary.all() as RawVideoStatusSummary[]).map((r) => ({
    status: r.status,
    videoCount: r.video_count,
    audioCount: r.audio_count,
  }));
}

function toStatusRow(r: RawVideoStatusRow): VideoStatusRow {
  return {
    youtubeId: r.youtube_id,
    title: r.title,
    videoStatus: r.video_status,
    audioStatus: r.audio_status,
    readyAt: r.ready_at,
    createdAt: r.created_at,
  };
}

export function getProblemStatusRows(limit = 200): VideoStatusRow[] {
  return (stmtGetProblemStatusRows.all(limit) as RawVideoStatusRow[]).map(toStatusRow);
}

export function getDownloadedVideos(limit = 300): DownloadedVideoRow[] {
  return (stmtGetDownloadedVideos.all(limit) as RawVideoStatusRow[]).map(toStatusRow);
}
