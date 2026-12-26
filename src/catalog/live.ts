import { db, immediate } from '../lib/db.ts';
import { MANUAL_CHANNEL_ID } from './manual-channel.ts';

export const LIVE_RECHECK_MS = 5 * 60_000;

// Keep the list's pending flag and the worker's claim in sync.
export const liveCheckDue = `s.checked_at <= ? AND (
  s.status IN ('offline','error') OR (s.status = 'live' AND NOT EXISTS (
    SELECT 1 FROM live_state WHERE channel_id = c.id
      AND status IN ('starting','live','reconnecting') AND worker_fresh_until > ?
  )))`;

const pageHeartbeat = db.prepare('UPDATE live_state SET page_active_at = ? WHERE id = 1');
const active = `status IN ('starting','live','reconnecting') AND worker_fresh_until > ?
  AND EXISTS (SELECT 1 FROM channels WHERE id = channel_id AND live_enabled = 1)`;
const playbackHeartbeat = db.prepare(`UPDATE live_state SET player_active_at = ?
  WHERE generation = ? AND ${active}`);

export function recordLiveActivity(page: boolean, generation: number | false) {
  const now = Date.now();
  if (page) pageHeartbeat.run(now);
  return generation === false || !!playbackHeartbeat.run(now, generation, now).changes;
}

const snapshot = db.prepare(`SELECT generation, status, channel_id AS channelId,
  title, actual_height AS actualHeight, (${active}) AS active FROM live_state WHERE id = 1`);

export function liveStatus() {
  const row = snapshot.get(Date.now());
  if (!row) throw new Error('Missing live state');
  const { generation, status, channelId, title, actualHeight, active } = row;
  if (active) return { generation, status, channelId, title, actualHeight };
  return {
    generation,
    status: status === 'idle' || status === 'ended' ? status : 'error',
    channelId: null,
    title: null,
    actualHeight: null,
  };
}

const available =
  db.prepare(`SELECT 1 FROM channels c JOIN channel_live_status s ON c.id = s.channel_id
  WHERE c.id = ? AND c.id != ? AND c.live_enabled = 1 AND s.status = 'live'
    AND s.checked_at <= ?`);

export function canSwitch(channelId: number) {
  return !!available.get(channelId, MANUAL_CHANNEL_ID, Date.now());
}

const enabled = db.prepare('SELECT 1 FROM channels WHERE id = ? AND live_enabled = 1');
const invalidate = db.prepare(
  "DELETE FROM channel_live_status WHERE channel_id = ? AND status != 'checking'",
);

export function canCheckChannel(channelId: number) {
  return channelId !== MANUAL_CHANNEL_ID && !!enabled.get(channelId);
}

// A missing result is already the discovery worker's highest priority.
export function requestLiveCheck(channelId: number) {
  immediate(() => {
    invalidate.run(channelId);
    pageHeartbeat.run(Date.now());
  });
}

const list = db.prepare(`
  SELECT c.id, COALESCE(NULLIF(c.display_name,''), c.name) AS name,
         CASE WHEN s.status = 'checking' AND s.check_started_at <= ? THEN 'error'
              ELSE COALESCE(s.status, 'unknown') END AS status,
         s.checked_at AS checkedAt, s.title, (${liveCheckDue}) AS due,
         EXISTS (SELECT 1 FROM live_state WHERE channel_id = c.id
                 AND status = 'live' AND worker_fresh_until > ?) AS current
  FROM channels c LEFT JOIN channel_live_status s ON s.channel_id = c.id
  WHERE c.live_enabled = 1 AND c.id != ?
  ORDER BY c.sort_order = 0, c.sort_order, 2, c.id`);

export function liveChannels() {
  // Two bounded metadata calls plus cleanup. A dead worker may never restart.
  const now = Date.now();
  return list
    .all(now - 300_000, now - LIVE_RECHECK_MS, now, now, MANUAL_CHANNEL_ID)
    .map(({ due, ...row }) => ({
      ...row,
      pending: row.status === 'checking' || row.status === 'unknown' || !!due,
    }));
}

const settings = db.prepare(`
  SELECT max_height AS maxHeight,
         CASE WHEN status = 'live' AND worker_fresh_until > ? THEN actual_height END AS actualHeight
  FROM live_settings JOIN live_state USING (id) WHERE id = 1
`);

export function liveSettings() {
  return settings.get(Date.now()) as { maxHeight: number; actualHeight: number | null };
}

export function saveLiveHeight(maxHeight: 360 | 480) {
  db.prepare('UPDATE live_settings SET max_height = ? WHERE id = 1').run(maxHeight);
}

export function setChannelLiveEnabled(channelId: number, enabled: boolean) {
  return immediate(() => {
    const result = db
      .prepare('UPDATE channels SET live_enabled = ? WHERE id = ? AND id != ?')
      .run(enabled ? 1 : 0, channelId, MANUAL_CHANNEL_ID);
    if (!result.changes) return false;
    if (!enabled) {
      db.prepare('DELETE FROM channel_live_status WHERE channel_id = ?').run(channelId);
      // Fence late startup and recovery writes without resetting list activity.
      db.prepare(`UPDATE live_state SET generation = generation + 1, status = 'idle',
        channel_id = NULL, title = NULL, actual_height = NULL,
        player_active_at = NULL, worker_fresh_until = NULL WHERE channel_id = ?`).run(channelId);
    }
    return true;
  });
}
