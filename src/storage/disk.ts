/**
 * disk.ts — checks disk usage and cleans up old video/audio files
 * when usage exceeds the high watermark.
 */

import { lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../config.ts';
import { db } from '../lib/db.ts';
import { isValidVideoId } from '../lib/validation.ts';
import { getDiskUsageRatio } from './disk-status.ts';
import { mediaDirectory, mediaExtension } from './paths.ts';

// ── Cleanup ───────────────────────────────────────────────────────────────────

// Pending jobs may resume yt-dlp partials or retry remuxing an existing M4A.
const protectedDownloads = db.prepare(`
  SELECT CASE WHEN json_valid(payload) THEN json_extract(payload, '$.youtubeId') END AS youtubeId
  FROM jobs WHERE status IN ('pending', 'processing')
    AND type IN ('download_video', 'download_audio')
`);

interface FileEntry extends DeletedFile {
  path: string;
  mtimeMs: number;
  temporary: boolean;
}

function collectFiles(type: MediaType, isProtected: (id: string) => boolean): FileEntry[] {
  const dir = mediaDirectory(config.MEDIA_DIR, type);
  const extension = mediaExtension(type);
  const files: FileEntry[] = [];
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
  for (const name of readdirSync(dir)) {
    const youtubeId = name.split('.', 1)[0];
    if (!isValidVideoId(youtubeId) || isProtected(youtubeId)) continue;
    const temporary = name !== youtubeId + extension;
    if (temporary && !/\.(?:part(?:-Frag\d+)?|ytdl|remux)$/.test(name)) continue;
    const path = join(dir, name);
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (file?.isFile()) files.push({ path, mtimeMs: file.mtimeMs, youtubeId, type, temporary });
  }
  return files;
}

export type MediaType = 'video' | 'audio';

export interface DeletedFile {
  youtubeId: string;
  type: MediaType;
}

function cleanup(
  onDeleted: (file: DeletedFile) => void,
  isDownloadActive: (id: string) => boolean,
): void {
  const protectedIds = new Set<string>();
  for (const row of protectedDownloads.all()) {
    if (isValidVideoId(row.youtubeId)) protectedIds.add(row.youtubeId);
  }
  const isProtected = (id: string) => protectedIds.has(id) || isDownloadActive(id);
  const files = [...collectFiles('video', isProtected), ...collectFiles('audio', isProtected)];
  // Reclaim abandoned work before evicting ready media.
  files.sort((a, b) => Number(b.temporary) - Number(a.temporary) || a.mtimeMs - b.mtimeMs);

  for (let i = 0; i < files.length; i++) {
    const { path, youtubeId, type, temporary } = files[i];
    if (i % 10 === 0 || (!temporary && files[i - 1]?.temporary)) {
      const usage = getDiskUsageRatio();
      if (usage === undefined || usage <= config.DISK_LOW_WATERMARK) break;
    }
    try {
      unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    console.log(`disk cleanup: removed ${path}`);
    if (!temporary) onDeleted({ youtubeId, type });
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

export async function checkDisk(
  onDeleted: (file: DeletedFile) => void,
  isDownloadActive: (id: string) => boolean = () => false,
): Promise<void> {
  const usage = getDiskUsageRatio();
  if (usage === undefined) return;
  if (usage >= config.DISK_HIGH_WATERMARK) {
    console.log(`disk usage ${Math.round(usage * 100)}% — starting cleanup`);
    cleanup(onDeleted, isDownloadActive);
  }
}
