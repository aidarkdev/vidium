import { lstatSync } from 'node:fs';
import { readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { db } from './db.ts';
import { isValidVideoId } from './validation.ts';

const enabled = db.prepare('SELECT enabled FROM shorts_cleaner WHERE id = 1');
const setEnabled = db.prepare('UPDATE shorts_cleaner SET enabled = ? WHERE id = 1');
const mark = db.prepare(
  `UPDATE videos SET is_short = 1
   WHERE youtube_id = ? AND channel_id = ? AND source_type = 'channel'`,
);
const marked = db.prepare(
  "SELECT youtube_id FROM videos WHERE is_short = 1 AND source_type = 'channel'",
);
const cancel = db.prepare(
  `DELETE FROM jobs WHERE status = 'pending'
   AND type IN ('download_video', 'download_audio', 'download_thumbnail')
   AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.youtubeId') END = ?`,
);
const active = db.prepare(
  `SELECT 1 FROM jobs WHERE status = 'processing'
   AND type IN ('download_video', 'download_audio', 'download_thumbnail')
   AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.youtubeId') END = ? LIMIT 1`,
);
const reset = db.prepare(
  "UPDATE videos SET video_status = 'none', audio_status = 'none' WHERE youtube_id = ? AND is_short = 1",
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

export function markedShorts(): string[] {
  return (marked.all() as { youtube_id: string }[]).map((row) => row.youtube_id);
}

// Synchronous SQLite calls serialize with the job drain in this worker process.
export function prepareShortCleanup(id: string): boolean {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!shortsCleanerEnabled()) {
      db.exec('COMMIT');
      return false;
    }
    cancel.run(id); // Also cancels jobs restored by resetStale() after a restart.
    const safe = !active.get(id);
    db.exec('COMMIT');
    return safe;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function finishShortCleanup(id: string): void {
  if (shortsCleanerEnabled()) reset.run(id);
}

// yt-dlp may leave .part, format-suffixed, and .ytdl files. Match only this
// validated ID followed by a dot; never traverse directories or Cinema.
export async function removeShortFiles(
  mediaDir: string,
  id: string,
  stillEnabled: () => boolean = shortsCleanerEnabled,
): Promise<void> {
  if (!isValidVideoId(id)) throw new Error('invalid Shorts video ID');
  for (const name of ['videos', 'audio', 'thumbs']) {
    const dir = join(mediaDir, name);
    let files: string[];
    try {
      if (!lstatSync(dir).isDirectory()) throw new Error(`unsafe media directory: ${dir}`);
      files = await readdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for (const file of files) {
      if (!file.startsWith(`${id}.`)) continue;
      if (!stillEnabled()) throw new Error('Shorts cleaner paused during file cleanup');
      try {
        await unlink(join(dir, file));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
}
