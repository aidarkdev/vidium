import { db } from '../lib/db.ts';
import { LIVE_RECHECK_MS } from './live.ts';
import { MANUAL_CHANNEL_ID } from './manual-channel.ts';
import { canCheckLive, fetchLiveStream, LiveCheckCancelled } from '../infrastructure/ytdlp.ts';

const pageActive = db.prepare('SELECT 1 FROM live_state WHERE id = 1 AND page_active_at > ?');
const checking =
  db.prepare(`SELECT 1 FROM channel_live_status s JOIN channels c ON c.id = s.channel_id
  WHERE c.live_enabled = 1 AND s.channel_id = ? AND s.status = 'checking' AND s.check_started_at = ?`);
const claim = db.prepare(`
  INSERT INTO channel_live_status (channel_id, status, check_started_at)
  SELECT c.id, 'checking', ? FROM channels c
  LEFT JOIN channel_live_status s ON s.channel_id = c.id
  WHERE c.live_enabled = 1 AND c.id != ?
    AND (s.channel_id IS NULL OR (s.status IN ('offline','error') AND s.checked_at <= ?))
  ORDER BY s.checked_at, c.id LIMIT 1
  ON CONFLICT(channel_id) DO UPDATE SET status = 'checking',
    check_started_at = excluded.check_started_at, youtube_id = NULL, title = NULL
  RETURNING channel_id, (SELECT url FROM channels WHERE id = channel_id) AS url`);

const cancel = db.prepare(`DELETE FROM channel_live_status
  WHERE channel_id = ? AND status = 'checking' AND check_started_at = ?`);

const finish = db.prepare(`
  UPDATE channel_live_status SET status = ?, checked_at = ?, youtube_id = ?, title = ?
  WHERE channel_id = ? AND status = 'checking' AND check_started_at = ?
    AND EXISTS (SELECT 1 FROM channels WHERE id = channel_id AND live_enabled = 1)`);

// Only after acquiring the worker lock: no previous check can still publish.
export function recoverLiveChecks() {
  db.prepare(`UPDATE channel_live_status SET status = 'error', checked_at = check_started_at,
    youtube_id = NULL, title = NULL WHERE status = 'checking'`).run();
}

export async function pollLiveChannels(stopping: () => boolean) {
  while (!stopping() && canCheckLive()) {
    const check = startLiveCheck(fetchLiveStream);
    if (!check) return;
    await check;
  }
}

export function startLiveCheck(fetchStream: typeof fetchLiveStream) {
  const now = Date.now();
  if (!pageActive.get(now - 60_000)) return;
  const channel = claim.get(now, MANUAL_CHANNEL_ID, now - LIVE_RECHECK_MS) as
    | { channel_id: number; url: string }
    | undefined;
  if (!channel) return;

  const current = () =>
    !!pageActive.get(Date.now() - 60_000) && !!checking.get(channel.channel_id, now);
  return fetchStream(channel.url, current).then(
    (stream) => {
      finish.run(
        stream ? 'live' : 'offline',
        Date.now(),
        stream?.youtubeId ?? null,
        stream?.title ?? null,
        channel.channel_id,
        now,
      );
      return true;
    },
    (error) => {
      if (error instanceof LiveCheckCancelled) cancel.run(channel.channel_id, now);
      else finish.run('error', Date.now(), null, null, channel.channel_id, now);
      return true;
    },
  );
}
