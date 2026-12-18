import { db } from '../lib/db.ts';
import { MANUAL_CHANNEL_ID } from './manual-channel.ts';

export interface TagLabel {
  tag: string;
  label: string;
  sortOrder: number;
}

export type TagMoveDirection = 'up' | 'down';

const stmtGetOrderedTags = db.prepare(`
  SELECT tl.tag
  FROM tags tl
  WHERE EXISTS (SELECT 1 FROM channel_tags ct WHERE ct.tag = tl.tag)
  ORDER BY CASE WHEN tl.sort_order = 0 THEN 1 ELSE 0 END,
           tl.sort_order ASC,
           COALESCE(NULLIF(tl.label, ''), tl.tag) COLLATE NOCASE,
           tl.tag COLLATE NOCASE
`);
const stmtSetTagSortOrder = db.prepare(`UPDATE tags SET sort_order = ? WHERE tag = ?`);
const stmtDeleteTag = db.prepare(`DELETE FROM tags WHERE tag = ?`);
const stmtGetTags = db.prepare(`
  SELECT tl.tag, COALESCE(NULLIF(tl.label, ''), tl.tag) AS label, tl.sort_order AS sortOrder
  FROM tags tl
  WHERE EXISTS (
    SELECT 1 FROM channel_tags ct
    JOIN videos v ON v.channel_id = ct.channel_id
    WHERE ct.tag = tl.tag AND v.short_marked_at IS NULL
  )
  ORDER BY CASE WHEN tl.sort_order = 0 THEN 1 ELSE 0 END,
           tl.sort_order ASC,
           label COLLATE NOCASE,
           tl.tag COLLATE NOCASE
`);
const stmtGetGuestVisibleTags = db.prepare(`
  SELECT tl.tag, COALESCE(NULLIF(tl.label, ''), tl.tag) AS label, tl.sort_order AS sortOrder
  FROM tags tl
  WHERE EXISTS (
    SELECT 1
    FROM channel_tags ct
    JOIN channels c ON c.id = ct.channel_id
    JOIN videos v ON v.channel_id = c.id
     WHERE ct.tag = tl.tag
       AND v.short_marked_at IS NULL
      AND c.guest_visible = 1
      AND c.id != ?
  )
  ORDER BY CASE WHEN tl.sort_order = 0 THEN 1 ELSE 0 END,
           tl.sort_order ASC,
           label COLLATE NOCASE,
           tl.tag COLLATE NOCASE
`);
const stmtGetTag = db.prepare(
  `SELECT tag, COALESCE(NULLIF(label, ''), tag) AS label, sort_order AS sortOrder FROM tags WHERE tag = ?`,
);

export function normalizeChannelTags(rawTags: string): string[] {
  const seen = new Set<string>();
  return rawTags
    .toLowerCase()
    .replace(/[^\p{L}\p{N},_-]/gu, '')
    .split(',')
    .filter(Boolean)
    .filter((tag) => {
      if (seen.has(tag)) return false;
      seen.add(tag);
      return true;
    });
}

export function getAllTags(): TagLabel[] {
  return stmtGetTags.all() as unknown as TagLabel[];
}

export function getGuestVisibleTags(): TagLabel[] {
  return stmtGetGuestVisibleTags.all(MANUAL_CHANNEL_ID) as unknown as TagLabel[];
}

export function getTagLabel(tag: string): TagLabel | undefined {
  return stmtGetTag.get(tag) as TagLabel | undefined;
}

export function moveTag(tag: string, direction: TagMoveDirection): boolean {
  const normalized = normalizeChannelTags(tag)[0];
  if (!normalized || normalized !== tag) return false;

  const orderedTags = (stmtGetOrderedTags.all() as { tag: string }[]).map((row) => row.tag);
  const index = orderedTags.indexOf(tag);
  if (index === -1) return false;

  const nextIndex = direction === 'up' ? index - 1 : index + 1;
  if (nextIndex < 0 || nextIndex >= orderedTags.length) return false;

  [orderedTags[index], orderedTags[nextIndex]] = [orderedTags[nextIndex], orderedTags[index]];

  db.exec('BEGIN');
  try {
    orderedTags.forEach((item, idx) => {
      stmtSetTagSortOrder.run((idx + 1) * 10, item);
    });
    db.exec('COMMIT');
    return true;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function deleteTag(tag: string): boolean {
  const normalized = normalizeChannelTags(tag)[0];
  if (!normalized || normalized !== tag) return false;

  return stmtDeleteTag.run(tag).changes > 0;
}
