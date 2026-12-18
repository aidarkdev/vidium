import { db } from '../lib/db.ts';
import type { ViewerMode } from '../lib/guest-access.ts';
import {
  FEED_TAG_ALL,
  FEED_TAG_MANUAL,
  FEED_TAG_READY,
  normalizeGuestFeedTag,
} from './feed-tags.ts';
import { PUBLIC_VIDEO_COLUMNS, type PublicVideoRow } from './video.ts';

const PAGE_SIZE = 42;
const videos = 'FROM videos v';
const channels = 'JOIN channels c ON v.channel_id = c.id';
const tagged = `${videos} JOIN channel_tags ct ON ct.channel_id = v.channel_id`;
const byDate = 'v.date DESC, v.created_at DESC';
const byCreation = 'v.created_at DESC, v.date DESC';
const byReady = 'v.ready_at DESC';
const visible = 'v.short_marked_at IS NULL';
const guest = `c.guest_visible = 1 AND ${visible}`;
const ready = `${visible} AND (v.video_status = 'ready' OR v.audio_status = 'ready')`;
const manual = `v.source_type = 'manual' AND ${visible}`;
const withoutPolitics = `${visible} AND NOT EXISTS (
  SELECT 1 FROM channel_tags ct WHERE ct.channel_id = v.channel_id AND ct.tag = 'политика'
)`;

const allRows = `SELECT ${PUBLIC_VIDEO_COLUMNS} ${videos} LEFT ${channels}`;
const taggedRows = `SELECT ${PUBLIC_VIDEO_COLUMNS} ${tagged} ${channels}`;

function pageStatements(where: string, select = allRows, countFrom = videos, order = byDate) {
  return {
    count: db.prepare(`SELECT COUNT(*) AS count ${countFrom} WHERE ${where}`),
    rows: db.prepare(`${select} WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`),
  };
}

const userPages = {
  all: pageStatements(visible),
  channel: pageStatements(`v.channel_id = ? AND ${visible}`),
  tag: pageStatements(`ct.tag = ? AND ${visible}`, taggedRows, tagged),
  withoutPolitics: pageStatements(withoutPolitics),
  ready: pageStatements(ready, allRows, videos, byReady),
  manual: pageStatements(manual, allRows, videos, byCreation),
};
const guestPages = {
  all: pageStatements(guest, allRows, `${videos} ${channels}`),
  channel: pageStatements(`v.channel_id = ? AND ${guest}`, allRows, `${videos} ${channels}`),
  tag: pageStatements(`ct.tag = ? AND ${guest}`, taggedRows, `${tagged} ${channels}`),
};

interface FeedQuery {
  page: number;
  channelId: number;
  tag: string;
  showPolitics?: boolean;
}

export function loadFeedPage(mode: ViewerMode, query: FeedQuery) {
  function read(statements: typeof userPages.all, ...params: (number | string)[]) {
    const total = (statements.count.get(...params) as { count: number }).count;
    const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const requested = Math.floor(query.page);
    const page = Number.isFinite(requested) && requested > 0 ? Math.min(requested, pageCount) : 1;
    const cards = statements.rows.all(
      ...params,
      PAGE_SIZE,
      (page - 1) * PAGE_SIZE,
    ) as PublicVideoRow[];
    return { cards, page, pageSize: PAGE_SIZE, pageCount, total };
  }

  const pages = mode === 'guest' ? guestPages : userPages;
  if (query.channelId > 0) return read(pages.channel, query.channelId);
  const rawTag = query.tag.trim() || FEED_TAG_ALL;
  const tag = mode === 'guest' ? normalizeGuestFeedTag(rawTag) : rawTag;
  if (tag === FEED_TAG_READY) return read(userPages.ready);
  if (tag === FEED_TAG_MANUAL) return read(userPages.manual);
  if (tag !== FEED_TAG_ALL) return read(pages.tag, tag);
  if (mode === 'user' && query.showPolitics === false) return read(userPages.withoutPolitics);
  return read(pages.all);
}

const since = {
  all: db.prepare(`${allRows} WHERE v.created_at > ? AND ${visible} ORDER BY ${byDate} LIMIT 50`),
  channel: db.prepare(
    `${allRows} WHERE v.created_at > ? AND v.channel_id = ? AND ${visible} ORDER BY ${byDate} LIMIT 50`,
  ),
  tag: db.prepare(
    `${taggedRows} WHERE v.created_at > ? AND ct.tag = ? AND ${visible} ORDER BY ${byDate} LIMIT 50`,
  ),
  manual: db.prepare(
    `${allRows} WHERE v.created_at > ? AND ${manual} ORDER BY ${byCreation} LIMIT 50`,
  ),
  ready: db.prepare(`${allRows} WHERE ${ready} AND v.ready_at > ? ORDER BY ${byReady} LIMIT 50`),
};

export function getNewVideosSince(
  timestamp: string,
  channelId = 0,
  tag = FEED_TAG_ALL,
): PublicVideoRow[] {
  if (channelId > 0) return since.channel.all(timestamp, channelId) as PublicVideoRow[];
  if (tag === FEED_TAG_READY) return since.ready.all(timestamp) as PublicVideoRow[];
  if (tag === FEED_TAG_MANUAL) return since.manual.all(timestamp) as PublicVideoRow[];
  if (tag && tag !== FEED_TAG_ALL) return since.tag.all(timestamp, tag) as PublicVideoRow[];
  return since.all.all(timestamp) as PublicVideoRow[];
}
