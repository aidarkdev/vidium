import { db, immediate } from '../lib/db.ts';
import { MANUAL_CHANNEL_ID } from './manual-channel.ts';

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
