import { lstatSync } from 'node:fs';
import { readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { db } from './db.ts';
import { isValidVideoId } from './validation.ts';

const SHORTS_CLEANUP_DEPTH_DAYS = 14;
const enabled = db.prepare('SELECT enabled FROM shorts_cleaner WHERE id = 1');
const setEnabled = db.prepare('UPDATE shorts_cleaner SET enabled = ? WHERE id = 1');
const mark = db.prepare(
  `UPDATE videos SET short_marked_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')
   WHERE youtube_id = ? AND channel_id = ? AND source_type = 'channel' AND short_marked_at IS NULL`,
);
const downloadJob = `type IN ('download_video', 'download_audio', 'download_thumbnail')`;
const jobId = `CASE WHEN json_valid(payload) THEN json_extract(payload, '$.youtubeId') END`;
const active = `SELECT 1 FROM jobs WHERE status = 'processing' AND ${downloadJob}
                AND ${jobId} = videos.youtube_id`;
const marked = db.prepare(
  `SELECT youtube_id FROM videos WHERE source_type = 'channel'
   AND short_marked_at >= strftime('%Y-%m-%dT%H:%M:%SZ','now', ?)
   AND NOT EXISTS (${active})`,
);
const cancel = db.prepare(
  `DELETE FROM jobs WHERE status = 'pending' AND ${downloadJob} AND ${jobId} = ?`,
);
const cancelRestored = db.prepare(
  `DELETE FROM jobs WHERE status = 'pending' AND ${downloadJob}
   AND EXISTS (SELECT 1 FROM videos WHERE youtube_id = ${jobId}
               AND source_type = 'channel' AND short_marked_at IS NOT NULL)`,
);
const processing = db.prepare(
  `SELECT 1 FROM jobs WHERE status = 'processing' AND ${downloadJob} AND ${jobId} = ?`,
);
const reset = db.prepare(
  `UPDATE videos SET video_status = 'none', audio_status = 'none'
   WHERE youtube_id IN (SELECT value FROM json_each(?)) AND short_marked_at IS NOT NULL
   AND (video_status != 'none' OR audio_status != 'none') AND NOT EXISTS (${active})`,
);

export function shortsCleanerEnabled(): boolean {
  return enabled.get()?.enabled === 1;
}

export function setShortsCleanerEnabled(value: boolean): void {
  setEnabled.run(value ? 1 : 0);
}

export function markShorts(channelId: number, ids: string[]): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (shortsCleanerEnabled()) {
      for (const id of new Set(ids)) {
        if (!isValidVideoId(id)) throw new Error('invalid Shorts video ID');
        if (mark.run(id, channelId).changes) cancel.run(id);
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function cancelPendingShorts(): void {
  cancelRestored.run();
}

export function prepareShortCleanup(): Set<string> {
  const rows = marked.all(`-${SHORTS_CLEANUP_DEPTH_DAYS} days`) as { youtube_id: string }[];
  return new Set(rows.map((row) => row.youtube_id).filter(isValidVideoId));
}

export function finishShortCleanup(ids: Set<string>): void {
  if (ids.size && shortsCleanerEnabled()) reset.run(JSON.stringify([...ids]));
}

// yt-dlp may leave .part, format-suffixed, and .ytdl files. Match only this
// validated ID followed by a dot; never traverse directories or Cinema.
export async function removeShortFiles(
  mediaDir: string,
  ids: Set<string>,
  stillEnabled: () => boolean = shortsCleanerEnabled,
  onError: (...args: unknown[]) => void = console.error,
  readDir = readdir,
): Promise<Set<string>> {
  const cleaned = new Set(ids);
  for (const name of ['videos', 'audio', 'thumbs']) {
    if (!cleaned.size || !stillEnabled()) return new Set();
    const dir = join(mediaDir, name);
    let files: string[];
    try {
      if (!lstatSync(dir).isDirectory()) throw new Error(`unsafe media directory: ${dir}`);
      files = await readDir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for (const file of files) {
      const dot = file.indexOf('.');
      if (dot < 0) continue;
      const id = file.slice(0, dot);
      if (!cleaned.has(id)) continue;
      if (!stillEnabled()) return new Set();
      if (processing.get(id)) {
        cleaned.delete(id);
        continue;
      }
      try {
        await unlink(join(dir, file));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        cleaned.delete(id);
        onError(`Shorts cleanup failed for ${id}:`, error);
      }
    }
  }
  return cleaned;
}
