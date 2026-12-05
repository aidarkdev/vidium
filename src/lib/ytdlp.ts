/**
 * ytdlp.ts — wrapper over yt-dlp binary.
 *
 * All functions return promises and reject on non-zero exit code.
 * Proxy and cookies are applied automatically from config when set.
 */

import { spawn } from 'node:child_process';
import { chmod, rename, rm, stat, writeFile } from 'node:fs/promises';
import { config } from '../config.ts';
import { isValidVideoId, parseDate } from './validation.ts';

// ── Types ─────────────────────────────────────────────────────────────────────

interface RawEntry {
  id?: unknown;
  title?: unknown;
  upload_date?: unknown;
  duration?: unknown;
  webpage_url?: unknown;
}

export interface VideoMeta {
  youtubeId: string;
  title: string;
  date: string;
  duration: number;
}

export interface Chapter {
  title: string;
  start: number;
  end: number;
}

export interface CrawlEntry {
  youtubeId: string;
  title: string;
  date: string;
  duration: number;
}

export interface CrawlResult {
  channelYoutubeId: string;
  entries: CrawlEntry[];
}

// ── Internal ──────────────────────────────────────────────────────────────────

function baseArgs(): string[] {
  const args: string[] = ['--js-runtimes', `node:${process.execPath}`];
  if (config.YTDLP_PROXY) args.push('--proxy', config.YTDLP_PROXY);
  if (config.YTDLP_COOKIES) args.push('--cookies', config.YTDLP_COOKIES);
  return args;
}

function youtubeLangArgs(): string[] {
  return ['--extractor-args', `youtube:lang=${config.DEFAULT_LANG}`];
}

function run(args: string[], opts: { tolerant?: boolean; binary?: string } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const binary = opts.binary ?? 'yt-dlp';
    const proc = spawn(binary, args);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];

    proc.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    proc.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));

    proc.on('close', (code) => {
      const out = Buffer.concat(stdout).toString('utf8').trim();
      const err = Buffer.concat(stderr).toString('utf8').trim();
      if (code === 0 || (opts.tolerant && out.length > 0)) {
        resolve(out);
      } else {
        reject(new Error(err || `${binary} exited with code ${code}`));
      }
    });

    proc.on('error', reject);
  });
}

function parseChapters(data: { chapters?: unknown }): Chapter[] {
  if (!Array.isArray(data.chapters)) return [];

  return data.chapters
    .map((chapter) => {
      if (!chapter || typeof chapter !== 'object') return null;
      const row = chapter as {
        title?: unknown;
        start_time?: unknown;
        end_time?: unknown;
      };
      const title = typeof row.title === 'string' ? row.title.trim() : '';
      const start = typeof row.start_time === 'number' ? row.start_time : Number(row.start_time);
      const end = typeof row.end_time === 'number' ? row.end_time : Number(row.end_time);
      if (!title || !Number.isFinite(start) || !Number.isFinite(end) || end <= start || start < 0) {
        return null;
      }
      return {
        title,
        start: Math.floor(start),
        end: Math.floor(end),
      };
    })
    .filter((chapter): chapter is Chapter => chapter !== null);
}

// ── Public API ────────────────────────────────────────────────────────────────

/** Download video as MP4 ≤360p into destDir. Returns duration in seconds. */
export async function downloadVideo(youtubeId: string, destDir: string): Promise<number> {
  if (!isValidVideoId(youtubeId)) throw new Error(`invalid video ID: ${youtubeId}`);
  const out = await run([
    ...baseArgs(),
    '-f',
    '18/best[ext=mp4][height<=360]',
    '--merge-output-format',
    'mp4',
    '-o',
    `${destDir}/%(id)s.%(ext)s`,
    '--no-playlist',
    '-q',
    '--no-warnings',
    '--print',
    'after_move:%(duration)s',
    `https://www.youtube.com/watch?v=${youtubeId}`,
  ]);
  return parseInt(out.trim(), 10) || 0;
}

/** Download audio as M4A AAC into destDir. Returns duration in seconds. */
export async function downloadAudio(youtubeId: string, destDir: string): Promise<number> {
  if (!isValidVideoId(youtubeId)) throw new Error(`invalid video ID: ${youtubeId}`);
  const out = await run([
    ...baseArgs(),
    '-f',
    '140/bestaudio[ext=m4a]',
    '-o',
    `${destDir}/%(id)s.%(ext)s`,
    '--no-playlist',
    '-q',
    '--no-warnings',
    '--print',
    'after_move:%(duration)s',
    `https://www.youtube.com/watch?v=${youtubeId}`,
  ]);
  // YouTube M4A can be fragmented DASH. Publish a regular, seekable M4A
  // before the worker marks it ready; stream copy preserves the AAC packets.
  const destination = `${destDir}/${youtubeId}.m4a`;
  const temporary = `${destination}.remux`;
  try {
    const source = await stat(destination);
    await run(
      [
        '-nostdin',
        '-v',
        'error',
        '-y',
        '-i',
        destination,
        '-map',
        '0:a:0',
        '-c:a',
        'copy',
        '-movflags',
        '+faststart',
        '-f',
        'mp4',
        temporary,
      ],
      { binary: 'ffmpeg' },
    );
    if ((await stat(temporary)).size === 0) throw new Error('ffmpeg produced empty audio');
    await chmod(temporary, source.mode & 0o777);
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
  return parseInt(out.trim(), 10) || 0;
}

/** Download thumbnail from YouTube CDN into destDir as {youtubeId}.jpg. */
export async function downloadThumb(youtubeId: string, destDir: string): Promise<void> {
  if (!isValidVideoId(youtubeId)) throw new Error(`invalid video ID: ${youtubeId}`);
  const url = `https://i.ytimg.com/vi/${youtubeId}/mqdefault.jpg`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`thumbnail fetch failed: ${res.status} for ${youtubeId}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const destination = `${destDir}/${youtubeId}.jpg`;
  const temporary = `${destination}.part`;
  await writeFile(temporary, bytes);
  await rename(temporary, destination);
}

/** Fetch metadata for a single video without downloading. */
export async function fetchMeta(youtubeId: string): Promise<VideoMeta> {
  if (!isValidVideoId(youtubeId)) throw new Error(`invalid video ID: ${youtubeId}`);
  const raw = await run([
    ...baseArgs(),
    '--dump-single-json',
    '--no-playlist',
    '-q',
    '--no-warnings',
    `https://www.youtube.com/watch?v=${youtubeId}`,
  ]);
  const data = JSON.parse(raw);
  return {
    youtubeId: data.id as string,
    title: String(data.title ?? ''),
    date: parseDate(data.upload_date ?? ''),
    duration: typeof data.duration === 'number' ? data.duration : 0,
  };
}

/** Fetch YouTube chapters for a single video without downloading media. */
export async function fetchChapters(youtubeId: string): Promise<Chapter[]> {
  if (!isValidVideoId(youtubeId)) throw new Error(`invalid video ID: ${youtubeId}`);
  const raw = await run([
    ...baseArgs(),
    ...youtubeLangArgs(),
    '--dump-single-json',
    '--skip-download',
    '--no-playlist',
    '-q',
    '--no-warnings',
    `https://www.youtube.com/watch?v=${youtubeId}`,
  ]);
  return parseChapters(JSON.parse(raw));
}

/** Crawl a channel playlist (metadata only, no download). */
export async function crawlChannel(
  channelUrl: string,
  start: number,
  end: number,
): Promise<CrawlResult> {
  const TABS = ['videos', 'streams', 'shorts', 'playlists', 'featured'];
  const stripped = channelUrl.replace(/\/$/, '');
  const hasTab = TABS.some((t) => stripped.endsWith(`/${t}`));
  const url = hasTab ? stripped : `${stripped}/videos`;

  const raw = await run(
    [
      ...baseArgs(),
      '--skip-download',
      '--ignore-errors',
      '--no-warnings',
      '--quiet',
      '--playlist-items',
      `${start}:${end}`,
      '--dump-single-json',
      url,
    ],
    { tolerant: true },
  );

  const data = JSON.parse(raw) as { channel_id?: unknown; entries?: unknown[] };
  const entries = (data.entries ?? []) as RawEntry[];

  return {
    channelYoutubeId: typeof data.channel_id === 'string' ? data.channel_id : '',
    entries: entries
      .filter(
        (e) =>
          e != null &&
          isValidVideoId(String(e.id ?? '')) &&
          !String(e.webpage_url ?? '').includes('/shorts/'),
      )
      .map((e) => ({
        youtubeId: String(e.id),
        title: e.title != null ? String(e.title) : '',
        date: parseDate(e.upload_date != null ? String(e.upload_date) : ''),
        duration: typeof e.duration === 'number' ? e.duration : 0,
      })),
  };
}
