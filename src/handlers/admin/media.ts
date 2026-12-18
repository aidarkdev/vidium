import type { IncomingMessage, ServerResponse } from 'node:http';
import { checkCsrf, json, readJsonObject, requireAdminApi } from '../../lib/http.ts';
import { metadataStatus, requestMetadata } from '../../queue/repository.ts';
import { deleteJobById, deleteMedia, resetMedia } from '../../queue/admin.ts';
import { isValidVideoId, VIDEO_URL_RE } from '../../lib/validation.ts';

export async function handleAddVideo(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!requireAdminApi(req, res)) return;
  if (!checkCsrf(req, res)) return;

  const data = await readJsonObject(req, res);
  if (!data) return;

  const match = typeof data.url === 'string' && data.url.match(VIDEO_URL_RE);
  if (!match) return json(res, 400, { error: 'invalid YouTube video URL' });

  const result = requestMetadata(match[1]);
  json(res, result.status === 'queued' ? 202 : 200, { ok: true, ...result });
}

export function handleVideoJob(
  req: IncomingMessage,
  res: ServerResponse,
  params: Record<string, string>,
) {
  if (!requireAdminApi(req, res)) return;
  const id = Number(params.id);
  if (!/^[1-9]\d*$/.test(params.id) || !Number.isSafeInteger(id)) {
    return json(res, 400, { error: 'invalid job ID' });
  }
  const job = metadataStatus(id);
  if (!job) return json(res, 404, { error: 'not found' });
  json(res, 200, { ok: true, ...job });
}

async function handleMediaAction(
  req: IncomingMessage,
  res: ServerResponse,
  action: 'files' | 'video' | 'reset',
): Promise<void> {
  if (!requireAdminApi(req, res)) return;
  if (!checkCsrf(req, res)) return;

  const data = await readJsonObject(req, res);
  if (!data) return;
  if (!isValidVideoId(data.youtubeId)) return json(res, 400, { error: 'invalid request' });

  const result =
    action === 'reset' ? resetMedia(data.youtubeId) : deleteMedia(data.youtubeId, action);
  if (result === 'processing') return json(res, 409, { error: 'job_processing' });
  if (result === 'not_found') return json(res, 404, { error: 'not found' });
  if (result === 'file_error') return json(res, 500, { error: 'file deletion failed' });
  json(res, 200, { ok: true, ...result });
}

export function handleAdminDeleteVideoFiles(req: IncomingMessage, res: ServerResponse) {
  return handleMediaAction(req, res, 'files');
}

export function handleAdminDeleteVideo(req: IncomingMessage, res: ServerResponse) {
  return handleMediaAction(req, res, 'video');
}

export function handleAdminResetVideoStatus(req: IncomingMessage, res: ServerResponse) {
  return handleMediaAction(req, res, 'reset');
}

export async function handleAdminDeleteJob(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!requireAdminApi(req, res)) return;
  if (!checkCsrf(req, res)) return;

  const data = await readJsonObject(req, res);
  if (!data) return;

  if (typeof data.jobId !== 'number' || !Number.isSafeInteger(data.jobId) || data.jobId <= 0) {
    return json(res, 400, { error: 'invalid request' });
  }

  const result = deleteJobById(data.jobId);
  if (result === 'processing') return json(res, 409, { error: 'job_processing' });
  json(res, 200, { ok: true, ...result });
}
