import type { IncomingMessage, ServerResponse } from 'node:http';
import { liveChannels, recordLiveActivity } from '../catalog/live.ts';
import { checkCsrf, json, readJsonObject, requireSessionApi } from '../lib/http.ts';

export function handleLiveChannels(req: IncomingMessage, res: ServerResponse) {
  if (!requireSessionApi(req, res)) return;
  json(res, 200, { ok: true, channels: liveChannels() });
}

export async function handleLiveHeartbeat(req: IncomingMessage, res: ServerResponse) {
  if (!requireSessionApi(req, res) || !checkCsrf(req, res)) return;
  const data = await readJsonObject(req, res);
  if (!data) return;
  const { page, playing } = data;
  if (Object.keys(data).length !== 2 || typeof page !== 'boolean' || typeof playing !== 'boolean') {
    return json(res, 400, { error: 'invalid request' });
  }
  if (page || playing) recordLiveActivity(page, playing);
  json(res, 200, { ok: true });
}
