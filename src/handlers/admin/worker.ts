import type { IncomingMessage, ServerResponse } from 'node:http';
import { checkCsrf, json, readJsonObject, requireAdminApi } from '../../lib/http.ts';
import { setShortsCleanerEnabled } from '../../lib/shorts-cleaner.ts';
import { saveLimits, validLimits, workerStatus } from '../../queue/limits.ts';

export function handleWorkerLimits(req: IncomingMessage, res: ServerResponse) {
  if (!requireAdminApi(req, res)) return;
  json(res, 200, { ok: true, ...workerStatus() });
}

export async function handleSetWorkerLimits(req: IncomingMessage, res: ServerResponse) {
  if (!requireAdminApi(req, res) || !checkCsrf(req, res)) return;
  const data = await readJsonObject(req, res);
  if (!data) return;
  if (!validLimits(data)) return json(res, 400, { error: 'invalid request' });
  saveLimits(data);
  json(res, 200, { ok: true, ...workerStatus() });
}

export async function handleSetShortsCleaner(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!requireAdminApi(req, res)) return;
  if (!checkCsrf(req, res)) return;
  const data = await readJsonObject(req, res);
  if (!data) return;
  if (Object.keys(data).length !== 1 || typeof data.enabled !== 'boolean') {
    return json(res, 400, { error: 'invalid request' });
  }
  const { enabled } = data;
  setShortsCleanerEnabled(enabled);
  json(res, 200, { ok: true, enabled });
}
