import { request, type IncomingMessage, type ServerResponse } from 'node:http';
import { canSwitch, liveChannels, liveStatus, recordLiveActivity } from '../catalog/live.ts';
import { checkSwitchRateLimit } from '../lib/auth/ratelimit.ts';
import { checkCsrf, json, readJsonObject, requireSessionApi } from '../lib/http.ts';

export function handleLiveChannels(req: IncomingMessage, res: ServerResponse) {
  if (!requireSessionApi(req, res)) return;
  json(res, 200, { ok: true, channels: liveChannels() });
}

export async function handleLiveHeartbeat(req: IncomingMessage, res: ServerResponse) {
  if (!requireSessionApi(req, res) || !checkCsrf(req, res)) return;
  const data = await readJsonObject(req, res);
  if (!data) return;
  const { page, playing, generation } = data;
  if (
    Object.keys(data).length !== (playing ? 3 : 2) ||
    typeof page !== 'boolean' ||
    typeof playing !== 'boolean' ||
    (playing && !positiveId(generation))
  ) {
    return json(res, 400, { error: 'invalid request' });
  }
  if (!recordLiveActivity(page, playing && Number(generation))) {
    return json(res, 409, { error: 'stale_generation' });
  }
  json(res, 200, { ok: true });
}

function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function handleLiveStatus(req: IncomingMessage, res: ServerResponse) {
  if (!requireSessionApi(req, res)) return;
  json(res, 200, { ok: true, ...liveStatus() });
}

export function handleLiveStream(req: IncomingMessage, res: ServerResponse) {
  if (!requireSessionApi(req, res)) return;
  const generation = Number(/^\/live\/stream\?generation=([1-9]\d*)$/.exec(req.url ?? '')?.[1]);
  if (!positiveId(generation)) return json(res, 400, { error: 'invalid request' });
  const current = liveStatus();
  if (current.status !== 'live' || current.generation !== generation) {
    return json(res, 409, { error: 'stale_generation' });
  }
  if (!process.env.LIVE_SOCKET) return json(res, 503, { error: 'unavailable' });
  res.writeHead(200, {
    'Cache-Control': 'no-store',
    'X-Accel-Redirect': `/protected_live/${generation}`,
  });
  res.end();
}

export async function handleLiveSwitch(req: IncomingMessage, res: ServerResponse) {
  const session = requireSessionApi(req, res);
  if (!session || !checkCsrf(req, res)) return;
  const data = await readJsonObject(req, res);
  if (!data) return;
  const { channelId } = data;
  if (Object.keys(data).length !== 1 || !positiveId(channelId) || channelId <= 1) {
    return json(res, 400, { error: 'invalid request' });
  }
  if (!canSwitch(channelId)) return json(res, 409, { error: 'unavailable' });
  const socketPath = process.env.LIVE_SOCKET;
  if (!socketPath) return json(res, 503, { error: 'unavailable' });
  if (!checkSwitchRateLimit(session.userId)) return json(res, 429, { error: 'rate_limited' });
  const generation = await selectChannel(socketPath, channelId);
  if (generation === null) return json(res, 409, { error: 'unavailable' });
  if (!generation) return json(res, 503, { error: 'unavailable' });
  json(res, 200, { ok: true, generation });
}

function selectChannel(socketPath: string, id: number) {
  return new Promise<number | null | undefined>((resolve) => {
    const options = {
      method: 'POST',
      socketPath,
      agent: false,
      path: `/select/${id}`,
      headers: { 'X-Deadline': Date.now() + 5000 },
      signal: AbortSignal.timeout(5000),
    };
    const command = request(options, (reply) => {
      reply.resume();
      const generation = Number(reply.headers['x-generation']);
      if (reply.statusCode === 409) resolve(null);
      else resolve(reply.statusCode === 200 && positiveId(generation) ? generation : undefined);
    });
    command.on('error', () => resolve(undefined));
    command.end();
  });
}
