/** API handlers for feed data, status polling, and session feed preferences. */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { MediaStatus } from '../catalog/video-types.ts';
import { updateSessionData } from '../lib/auth/sessions.ts';
import {
  checkCsrf,
  getOptionalSession,
  getQuery,
  json,
  readJsonObject,
  requireSessionApi,
} from '../lib/http.ts';
import { getNewVideosSince, loadFeedPage } from '../catalog/feed.ts';
import { getGuestVisibleVideo } from '../lib/guest-access.ts';
import { isValidUid } from '../lib/validation.ts';
import { getVideoByUid } from '../catalog/video.ts';

export async function handleSidebarMode(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const session = requireSessionApi(req, res);
  if (!session) return;
  if (!checkCsrf(req, res)) return;

  const data = await readJsonObject(req, res);
  if (!data) return;

  if (data.mode !== 'channels' && data.mode !== 'tags') {
    return json(res, 400, { error: 'invalid request' });
  }

  updateSessionData(session.sid, {
    ...session.data,
    sidebarMode: data.mode,
  });
  json(res, 200, { ok: true, mode: data.mode });
}

export async function handlePoliticsPreference(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const session = requireSessionApi(req, res);
  if (!session || !checkCsrf(req, res)) return;

  const data = await readJsonObject(req, res);
  if (!data) return;
  if (Object.keys(data).length !== 1 || typeof data.showPolitics !== 'boolean') {
    return json(res, 400, { error: 'invalid request' });
  }
  const { showPolitics } = data;
  updateSessionData(session.sid, { ...session.data, showPolitics });
  json(res, 200, { ok: true, showPolitics });
}

export function handleStatus(req: IncomingMessage, res: ServerResponse): void {
  const session = getOptionalSession(req);

  const ids = (getQuery(req).ids ?? '').split(',').filter(Boolean);
  if (!ids.length) return json(res, 200, {});

  const result: Record<string, { video: MediaStatus; audio: MediaStatus }> = {};
  for (const uid of ids) {
    if (!isValidUid(uid)) continue;
    const v = session ? getVideoByUid(uid) : getGuestVisibleVideo(uid);
    if (v) result[uid] = { video: v.videoStatus, audio: v.audioStatus };
  }

  json(res, 200, result);
}

export function handleSince(req: IncomingMessage, res: ServerResponse): void {
  if (!requireSessionApi(req, res)) return;

  const q = getQuery(req);
  const ts = parseInt(q.t ?? '0', 10);
  const sinceIso = new Date(Number.isFinite(ts) ? ts : 0).toISOString();
  const tag = (q.tag ?? '').trim();
  const channelId = Number.parseInt(q.channelId ?? '', 10);

  json(res, 200, getNewVideosSince(sinceIso, Number.isInteger(channelId) ? channelId : 0, tag));
}

export function handleFeedCards(req: IncomingMessage, res: ServerResponse): void {
  const session = getOptionalSession(req);

  const q = getQuery(req);
  const page = Number.parseInt(q.page ?? '1', 10);
  const channelId = Number.parseInt(q.channelId ?? '', 10);
  const result = loadFeedPage(session ? 'user' : 'guest', {
    page: Number.isInteger(page) && page > 0 ? page : 1,
    tag: q.tag ?? 'all',
    channelId: Number.isInteger(channelId) && channelId > 0 ? channelId : 0,
    showPolitics: session?.data.showPolitics,
  });
  json(res, 200, { ok: true, ...result });
}
