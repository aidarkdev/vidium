import { db } from '../lib/db.ts';
import { normalizeChapters } from './chapters.ts';
import type { MediaStatus, VideoChapter } from './video-types.ts';

export type PublicVideoRow = {
  uid: string;
  title: string;
  channelId: number | null;
  channelName: string;
  date: string;
  duration: number;
  videoStatus: MediaStatus;
  audioStatus: MediaStatus;
};

export interface VideoRow extends PublicVideoRow {
  youtubeId: string;
  chapters: VideoChapter[];
}

export const PUBLIC_VIDEO_COLUMNS = `
  v.uid, v.title, v.channel_id AS channelId,
  COALESCE(NULLIF(c.display_name,''), c.name, '') AS channelName,
  v.date, v.duration, v.video_status AS videoStatus, v.audio_status AS audioStatus`;

const detail = `
  SELECT ${PUBLIC_VIDEO_COLUMNS}, v.youtube_id AS youtubeId, v.chapters_json
  FROM videos v LEFT JOIN channels c ON v.channel_id = c.id
  WHERE v.short_marked_at IS NULL`;
const byYoutubeId = db.prepare(`${detail} AND v.youtube_id = ?`);
const byUid = db.prepare(`${detail} AND v.uid = ?`);

function parseChaptersJson(value: string): VideoChapter[] {
  if (!value) return [];
  try {
    return normalizeChapters(JSON.parse(value));
  } catch {
    return [];
  }
}

function readVideo(stmt: typeof byUid, id: string): VideoRow | undefined {
  const row = stmt.get(id) as
    | (PublicVideoRow & { youtubeId: string; chapters_json: string })
    | undefined;
  if (!row) return undefined;
  const { chapters_json, ...video } = row;
  return { ...video, chapters: parseChaptersJson(chapters_json) };
}

export function getVideoByYoutubeId(youtubeId: string): VideoRow | undefined {
  return readVideo(byYoutubeId, youtubeId);
}

export function getVideoByUid(uid: string): VideoRow | undefined {
  return readVideo(byUid, uid);
}
