/**
 * ytdlp.ts — wrapper over yt-dlp binary.
 *
 * Channel crawls may return partial results on non-zero exit.
 * Proxy and cookies are applied automatically from config when set.
 */

import { normalizeChapters } from '../catalog/chapters.ts';
import type { VideoChapter, VideoEntry } from '../catalog/video-types.ts';
import { config } from '../config.ts';
import { isValidVideoId, parseChannelUrl, parseDate } from '../lib/validation.ts';
import { runProcess } from './process.ts';
import { createExecutor, createRegistry, type MediaSlot } from './ytdlp-executor.ts';

// ── Types ─────────────────────────────────────────────────────────────────────

interface RawEntry {
  id?: unknown;
  title?: unknown;
  upload_date?: unknown;
  duration?: unknown;
  webpage_url?: unknown;
}

export type VideoMeta = Required<VideoEntry>;
export type Chapter = VideoChapter;
export type CrawlEntry = VideoMeta;

export interface CrawlResult {
  channelYoutubeId: string;
  entries: CrawlEntry[];
}

// ── Internal ──────────────────────────────────────────────────────────────────

const source = process.env.YTDLP_COOKIES ?? '';
const registry = createRegistry(config.DB_PATH, source, !!config.YTDLP_PROXY);
export const setYtdlpLimit = registry.setLimit;
export const canStartYtdlp = registry.canStart;
export const hasYtdlpCapacity = registry.hasCapacity;
export const drainYtdlp = registry.drain;

function baseArgs(cookies?: string): string[] {
  const args: string[] = ['--ignore-config', '--js-runtimes', `node:${process.execPath}`];
  if (config.YTDLP_PROXY) args.push('--proxy', config.YTDLP_PROXY);
  if (cookies) args.push('--cookies', cookies);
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

function invoke(
  cookies: string | undefined,
  args: string[],
  limits: typeof download | typeof crawl,
  onPartial?: (classification: string) => void,
  signal?: AbortSignal,
) {
  return runProcess('yt-dlp', [...baseArgs(cookies), ...args], {
    ...limits,
    classifyStderr,
    onPartial,
    signal,
  });
}

function run(slot: 'catalog' | MediaSlot, args: string[], limits: typeof download | typeof crawl) {
  return registry.execute(slot, (cookies, onPartial) => invoke(cookies, args, limits, onPartial));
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

  return normalizeChapters(
    data.chapters.map((chapter) => ({
      title: chapter?.title,
      start: chapter?.start_time,
      end: chapter?.end_time,
    })),
  );
}

// ── Public API ────────────────────────────────────────────────────────────────

/** Download video as MP4 ≤360p into destDir. Returns duration in seconds. */
export async function downloadVideo(
  youtubeId: string,
  destDir: string,
  slot: MediaSlot = 'media-1',
): Promise<number> {
  if (!isValidVideoId(youtubeId)) throw new Error(`invalid video ID: ${youtubeId}`);
  const out = await run(
    slot,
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
export async function downloadAudio(
  youtubeId: string,
  destDir: string,
  slot: MediaSlot = 'media-1',
): Promise<number> {
  if (!isValidVideoId(youtubeId)) throw new Error(`invalid video ID: ${youtubeId}`);
  const out = await run(
    slot,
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
  return parseInt(out.trim(), 10) || 0;
}

/** Fetch metadata for a single video without downloading. */
export async function fetchMeta(youtubeId: string): Promise<VideoMeta> {
  if (!isValidVideoId(youtubeId)) throw new Error(`invalid video ID: ${youtubeId}`);
  const raw = await run(
    'catalog',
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
export async function fetchChapters(
  youtubeId: string,
  slot: MediaSlot = 'media-1',
): Promise<Chapter[]> {
  if (!isValidVideoId(youtubeId)) throw new Error(`invalid video ID: ${youtubeId}`);
  const raw = await run(
    slot,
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

export class LiveCheckCancelled extends Error {}

const liveArgs = [
  '--skip-download',
  '--no-cache-dir',
  '--retries',
  '0',
  '--extractor-retries',
  '0',
];

async function inspectStreams(
  cookies: string | undefined,
  name: string,
  current: () => boolean,
  signal?: AbortSignal,
) {
  const raw = await invoke(
    cookies,
    [
      ...liveArgs,
      '--flat-playlist',
      '--playlist-end',
      '20',
      '--dump-single-json',
      `https://www.youtube.com/@${encodeURIComponent(name)}/streams`,
    ],
    metadata,
    undefined,
    signal,
  );
  const { entries } = parseOutput(raw);
  if (!Array.isArray(entries) || entries.length > 20) throw new Error('invalid streams');
  const urls: string[] = [];
  for (const entry of entries) {
    if (entry.live_status !== 'is_live') continue;
    if (!isValidVideoId(entry.id)) throw new Error('invalid stream');
    urls.push(`https://www.youtube.com/watch?v=${entry.id}`);
  }
  if (!urls.length) return '';
  if (!current()) throw new LiveCheckCancelled('live check expired');
  return inspectVideos(cookies, urls, signal);
}

async function inspectVideos(cookies: string | undefined, urls: string[], signal?: AbortSignal) {
  const details = await invoke(
    cookies,
    [
      ...liveArgs,
      '--ignore-no-formats-error',
      '--no-playlist',
      '--abort-on-error',
      '--dump-json',
      ...urls,
    ],
    metadata,
    undefined,
    signal,
  );
  if (!details.trim() || details.trim().split('\n').length !== urls.length)
    throw new Error('incomplete metadata');
  return details;
}

/** One catalog permit bounds the whole check, including confirmation of live candidates. */
export async function fetchLiveStream(channelUrl: string, current: () => boolean) {
  const channel = parseChannelUrl(channelUrl);
  if (!channel) throw new Error('invalid channel');
  const details = await registry.execute('catalog', (cookies) =>
    inspectStreams(cookies, channel.name, current),
  );
  const newest = newestStream(details);
  return newest && { youtubeId: newest.id, title: newest.title };
}

const live = createExecutor('live', config.DB_PATH, source);

export async function resolveLiveStream(channelUrl: string, signal: AbortSignal, id?: string) {
  if (id) {
    if (!isValidVideoId(id)) throw new Error('invalid stream');
    const details = await live((cookies) =>
      inspectVideos(cookies, [`https://www.youtube.com/watch?v=${id}`], signal),
    );
    return newestStream(details, id);
  }
  const channel = parseChannelUrl(channelUrl);
  if (!channel) throw new Error('invalid channel');
  const details = await live((cookies) =>
    inspectStreams(cookies, channel.name, () => !signal.aborted, signal),
  );
  const stream = newestStream(details);
  if (!stream) throw new Error('no_live');
  return stream;
}

function newestStream(details: string, expectedId?: string) {
  if (!details) return null;
  const videos = details.trim().split('\n').map(parseOutput);
  if (expectedId) {
    const video = videos[0];
    if (video.id !== expectedId) throw new Error('unexpected stream');
    if (video.live_status === 'was_live' || video.live_status === 'post_live') return null;
    if (video.live_status !== 'is_live') throw new Error('unknown live status');
  }
  const active = videos.filter((video) => video.live_status === 'is_live');
  if (!active.length) return null;
  if (
    active.length > 1 &&
    active.some((v) => !Number.isFinite(v.release_timestamp) || v.release_timestamp <= 0)
  ) {
    throw new Error('unknown_start_time');
  }
  const [newest, second] = active.sort((a, b) => b.release_timestamp - a.release_timestamp);
  if (second && newest.release_timestamp === second.release_timestamp) {
    throw new Error('unknown_start_time');
  }
  if (!isValidVideoId(newest.id)) throw new Error('invalid stream');
  return {
    id: newest.id,
    title: typeof newest.title === 'string' ? newest.title : '',
    formats: newest.formats,
  };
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
    'catalog',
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
