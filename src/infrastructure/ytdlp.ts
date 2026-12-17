/**
 * ytdlp.ts — wrapper over yt-dlp binary.
 *
 * Channel crawls may return partial results on non-zero exit.
 * Proxy and cookies are applied automatically from config when set.
 */

import { rename, writeFile } from 'node:fs/promises';
import { config } from '../config.ts';
import { isValidVideoId, parseDate } from '../lib/validation.ts';
import { remuxAudio } from './ffmpeg.ts';
import { runProcess } from './process.ts';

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

const download = { timeoutMs: 6 * 3600_000, maxStdoutBytes: 64 * 1024 };
const metadata = { timeoutMs: 120_000, maxStdoutBytes: 16 * 1024 ** 2 };
const crawl = {
  timeoutMs: 3600_000,
  maxStdoutBytes: 256 * 1024 ** 2,
  warnStdoutBytes: 32 * 1024 ** 2,
  tolerant: true,
};

// Only fixed labels may reach logs or job errors, never matched text or URLs.
function classifyStderr(tail: string): string {
  if (
    /ProxyError|unable to connect to proxy|proxy connection failed|SOCKS\d? (?:proxy )?error|407 Proxy Authentication Required/i.test(
      tail,
    )
  ) {
    return 'proxy_connection_failed';
  }
  if (
    /cookies?.{0,60}(?:expired|no longer valid|invalid)|invalid cookies?|does not look like a Netscape format cookies file/i.test(
      tail,
    )
  ) {
    return 'cookies_expired_or_invalid';
  }
  if (/HTTP Error 429|too many requests|rate.limit exceeded/i.test(tail)) return 'rate_limited';
  if (/requested format (?:is )?not available|no video formats found/i.test(tail))
    return 'format_unavailable';
  if (
    /no supported JavaScript runtime|(?:JS|JavaScript) runtime.{0,60}(?:failed|not found|unavailable)/i.test(
      tail,
    )
  )
    return 'js_runtime_error';
  if (/sign in to confirm|login required|authentication required|sign in to view/i.test(tail))
    return 'authentication_required';
  if (/video (?:is )?unavailable|private video|video has been removed/i.test(tail))
    return 'video_unavailable';
  if (
    /connection (?:refused|reset|timed out)|network is unreachable|temporary failure in name resolution|read timed out/i.test(
      tail,
    )
  )
    return 'network_error';
  return 'unknown_error';
}

function run(args: string[], limits: typeof download | typeof crawl) {
  return runProcess('yt-dlp', [...baseArgs(), ...args], { ...limits, classifyStderr });
}

function parseOutput(raw: string) {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('yt-dlp returned invalid JSON');
  }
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
  const out = await run(
    [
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
    ],
    download,
  );
  return parseInt(out.trim(), 10) || 0;
}

/** Download audio as M4A AAC into destDir. Returns duration in seconds. */
export async function downloadAudio(youtubeId: string, destDir: string): Promise<number> {
  if (!isValidVideoId(youtubeId)) throw new Error(`invalid video ID: ${youtubeId}`);
  const out = await run(
    [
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
    ],
    download,
  );
  await remuxAudio(`${destDir}/${youtubeId}.m4a`);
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
  const raw = await run(
    [
      '--dump-single-json',
      '--no-playlist',
      '-q',
      '--no-warnings',
      `https://www.youtube.com/watch?v=${youtubeId}`,
    ],
    metadata,
  );
  const data = parseOutput(raw);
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
  const raw = await run(
    [
      ...youtubeLangArgs(),
      '--dump-single-json',
      '--skip-download',
      '--no-playlist',
      '-q',
      '--no-warnings',
      `https://www.youtube.com/watch?v=${youtubeId}`,
    ],
    metadata,
  );
  return parseChapters(parseOutput(raw));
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
      '--skip-download',
      '--ignore-errors',
      '--no-warnings',
      '--quiet',
      '--playlist-items',
      `${start}:${end}`,
      '--dump-single-json',
      url,
    ],
    crawl,
  );

  const data = parseOutput(raw) as { channel_id?: unknown; entries?: unknown[] };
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
