import { db, immediate } from '../lib/db.ts';
import { MANUAL_CHANNEL_ID } from './manual-channel.ts';

const heartbeat = db.prepare(`UPDATE live_state SET
  page_active_at = COALESCE(?, page_active_at),
  player_active_at = COALESCE(?, player_active_at) WHERE id = 1`);

export function recordLiveActivity(page: boolean, playing: boolean) {
  const now = Date.now();
  heartbeat.run(page ? now : null, playing ? now : null);
}

const list = db.prepare(`
  SELECT c.id, COALESCE(NULLIF(c.display_name,''), c.name) AS name,
         CASE WHEN s.status = 'checking' AND s.check_started_at <= ? THEN 'error'
              ELSE COALESCE(s.status, 'unknown') END AS status,
         s.checked_at AS checkedAt, s.title,
         EXISTS (SELECT 1 FROM live_state WHERE channel_id = c.id
                 AND status = 'live' AND worker_fresh_until > ?) AS current
  FROM channels c LEFT JOIN channel_live_status s ON s.channel_id = c.id
  WHERE c.live_enabled = 1 AND c.id != ?
  ORDER BY c.sort_order = 0, c.sort_order, 2, c.id`);

export function liveChannels() {
  // Two bounded metadata calls plus cleanup. A dead worker may never restart.
  const now = Date.now();
  return list.all(now - 300_000, now, MANUAL_CHANNEL_ID);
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
