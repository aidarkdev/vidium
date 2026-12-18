/**
 * rss.ts — fetches and parses YouTube channel Atom feed.
 *
 * Feed URL: https://www.youtube.com/feeds/videos.xml?channel_id=CHANNEL_ID
 * Feed contains up to 15 most recent videos.
 */

import type { VideoEntry } from '../catalog/video-types.ts';
import { isValidVideoId, parseDate } from '../lib/validation.ts';

/** Decode common HTML entities found in YouTube feed titles. */
function decodeEntities(s: string): string {
  return s
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&#x27;', "'")
    .replaceAll('&#x2F;', '/');
}

// ── Types ─────────────────────────────────────────────────────────────────────

export type RssEntry = Omit<VideoEntry, 'duration'>;

// ── Internal ──────────────────────────────────────────────────────────────────

const FEED_URL = 'https://www.youtube.com/feeds/videos.xml?channel_id=';
const CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{22}$/;

function validXmlStructure(xml: string): boolean {
  const stack: string[] = [];
  const tokens = xml.match(/<(?:"[^"]*"|'[^']*'|[^'">])*>/g) ?? [];
  for (const token of tokens) {
    if (token.startsWith('<?') || token.startsWith('<!')) continue;
    const name = token.match(/^<\/?([A-Za-z][\w:.-]*)/)?.[1];
    if (!name) return false;
    if (token.startsWith('</')) {
      if (stack.pop() !== name) return false;
    } else if (!token.endsWith('/>')) {
      stack.push(name);
    }
  }
  return stack.length === 0 && (xml.match(/</g) ?? []).length === tokens.length;
}

function extract(entry: string, tag: string): string {
  const match = entry.match(
    new RegExp(`<${tag}[^>]*>(?:<!\\[CDATA\\[)?(.*?)(?:\\]\\]>)?</${tag}>`, 's'),
  );
  return match ? match[1].trim() : '';
}

function parseEntry(raw: string): RssEntry | null {
  const id = extract(raw, 'yt:videoId');
  if (!isValidVideoId(id)) return null;
  return {
    youtubeId: id,
    title: decodeEntities(extract(raw, 'title')),
    date: parseDate(extract(raw, 'published')),
  };
}

// ── Public API ────────────────────────────────────────────────────────────────

export async function fetchFeed(channelId: string): Promise<RssEntry[]> {
  const res = await fetch(`${FEED_URL}${channelId}`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`RSS fetch failed for channel ${channelId}: ${res.status}`);

  const xml = await res.text();
  return xml
    .split('<entry>')
    .slice(1)
    .map((chunk) => parseEntry(chunk.split('</entry>')[0]))
    .filter((e): e is RssEntry => e !== null);
}

/** YouTube's unofficial generated Shorts playlist; never accept a URL as input. */
export async function fetchShortsFeed(channelId: string): Promise<string[]> {
  if (!CHANNEL_ID_RE.test(channelId)) throw new Error('invalid YouTube channel ID');
  const playlistId = `UUSH${channelId.slice(2)}`;
  const res = await fetch(`https://www.youtube.com/feeds/videos.xml?playlist_id=${playlistId}`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Shorts feed failed for ${channelId}: ${res.status}`);
  const xml = await res.text();
  // Reject truncated or mismatched feeds in their entirety; never classify from
  // partially parsed XML. YouTube supplies these identity fields in the root.
  const root = xml.match(/<feed\b[^>]*>([\s\S]*)<\/feed>\s*$/);
  if (
    !root ||
    !validXmlStructure(xml) ||
    !/<feed\b[^>]*xmlns="http:\/\/www\.w3\.org\/2005\/Atom"/.test(xml) ||
    extract(root[1].split('<entry>')[0], 'id') !== `yt:playlist:${playlistId}` ||
    extract(root[1].split('<entry>')[0], 'yt:playlistId') !== playlistId ||
    extract(root[1].split('<entry>')[0], 'yt:channelId') !== channelId
  )
    throw new Error('invalid Shorts feed identity');
  const body = root[1];
  const entries = body.match(/<entry>[\s\S]*?<\/entry>/g) ?? [];
  if (
    (body.match(/<entry>/g) ?? []).length !== entries.length ||
    (body.match(/<\/entry>/g) ?? []).length !== entries.length
  ) {
    throw new Error('malformed Shorts entries');
  }
  return entries.map((entry) => {
    const id = extract(entry, 'yt:videoId');
    if (
      !isValidVideoId(id) ||
      extract(entry, 'id') !== `yt:video:${id}` ||
      extract(entry, 'yt:channelId') !== channelId
    ) {
      throw new Error('invalid Shorts entry');
    }
    return id;
  });
}
