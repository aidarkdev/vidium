/** API handlers for administrative channel, video, tag, job, and user actions. */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { addChannel } from '../catalog/add-channel.ts';
import { MANUAL_CHANNEL_ID } from '../catalog/manual-channel.ts';
import { metadataStatus, requestMetadata } from '../queue/repository.ts';
import { checkCsrf, json, readJsonObject, requireAdminApi } from '../lib/http.ts';
import { setUserRole } from '../lib/auth/auth.ts';
import { deleteJobById, deleteMedia, resetMedia } from '../queue/admin.ts';
import { isValidVideoId, parseChannelUrl, VIDEO_URL_RE } from '../lib/validation.ts';
import {
  deleteTag,
  moveChannel as moveChannelOrder,
  moveTag as moveTagOrder,
  normalizeChannelTags,
  setChannelAutoDownload,
  setChannelDisplayName,
  setChannelGuestVisible,
  setChannelRssEnabled,
  setChannelTags,
} from '../lib/channel.ts';
import { setShortsCleanerEnabled } from '../lib/shorts-cleaner.ts';
import { saveLimits, validLimits, workerStatus } from '../queue/limits.ts';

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

export async function handleAddChannel(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!requireAdminApi(req, res)) return;
  if (!checkCsrf(req, res)) return;

  const data = await readJsonObject(req, res);
  if (!data) return;

  const channel = parseChannelUrl(data.url);
  if (!channel) {
    return json(res, 400, { error: 'invalid channel URL — use https://www.youtube.com/@name' });
  }

  const tags = data.tags ?? '';
  const displayName = data.displayName ?? '';
  if (typeof tags !== 'string' || typeof displayName !== 'string') {
    return json(res, 400, { error: 'invalid request' });
  }
  const result = addChannel(channel, tags, displayName);
  json(res, 200, { ok: true, ...result });
}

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

function isEditableChannelId(id: unknown): id is number {
  return typeof id === 'number' && Number.isInteger(id) && id > MANUAL_CHANNEL_ID;
}

export async function handleSetChannelDisplayName(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!requireAdminApi(req, res)) return;
  if (!checkCsrf(req, res)) return;

  const data = await readJsonObject(req, res);
  if (!data) return;

  if (!isEditableChannelId(data.channelId) || typeof data.displayName !== 'string') {
    return json(res, 400, { error: 'invalid request' });
  }

  const saved = setChannelDisplayName(data.channelId, data.displayName.trim());
  json(res, 200, { ok: true, saved });
}

export async function handleSetChannelTags(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!requireAdminApi(req, res)) return;
  if (!checkCsrf(req, res)) return;

  const data = await readJsonObject(req, res);
  if (!data) return;

  if (!isEditableChannelId(data.channelId) || typeof data.tags !== 'string') {
    return json(res, 400, { error: 'invalid request' });
  }

  const tags = normalizeChannelTags(data.tags).join(',');
  const saved = setChannelTags(data.channelId, tags);
  json(res, 200, { ok: true, saved, tags });
}

export async function handleSetChannelAutoDownload(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!requireAdminApi(req, res)) return;
  if (!checkCsrf(req, res)) return;

  const data = await readJsonObject(req, res);
  if (!data) return;

  if (
    !isEditableChannelId(data.channelId) ||
    (data.type !== 'video' && data.type !== 'audio') ||
    typeof data.enabled !== 'boolean'
  ) {
    return json(res, 400, { error: 'invalid request' });
  }

  const saved = setChannelAutoDownload(data.channelId, data.type, data.enabled);
  json(res, 200, { ok: true, saved, type: data.type, enabled: data.enabled });
}

export async function handleSetChannelGuestVisible(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!requireAdminApi(req, res)) return;
  if (!checkCsrf(req, res)) return;

  const data = await readJsonObject(req, res);
  if (!data) return;

  if (!isEditableChannelId(data.channelId) || typeof data.enabled !== 'boolean') {
    return json(res, 400, { error: 'invalid request' });
  }

  const saved = setChannelGuestVisible(data.channelId, data.enabled);
  json(res, 200, { ok: true, saved, enabled: data.enabled });
}

export async function handleSetChannelRssEnabled(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!requireAdminApi(req, res)) return;
  if (!checkCsrf(req, res)) return;

  const data = await readJsonObject(req, res);
  if (!data) return;

  if (!isEditableChannelId(data.channelId) || typeof data.enabled !== 'boolean') {
    return json(res, 400, { error: 'invalid request' });
  }

  const saved = setChannelRssEnabled(data.channelId, data.enabled);
  json(res, 200, { ok: true, saved, enabled: data.enabled });
}

export async function handleReorderChannel(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!requireAdminApi(req, res)) return;
  if (!checkCsrf(req, res)) return;

  const data = await readJsonObject(req, res);
  if (!data) return;

  if (
    !isEditableChannelId(data.channelId) ||
    (data.direction !== 'up' && data.direction !== 'down')
  ) {
    return json(res, 400, { error: 'invalid request' });
  }

  const moved = moveChannelOrder(data.channelId, data.direction);
  json(res, 200, { ok: true, moved });
}

export async function handleReorderTag(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!requireAdminApi(req, res)) return;
  if (!checkCsrf(req, res)) return;

  const data = await readJsonObject(req, res);
  if (!data) return;

  const tag = typeof data.tag === 'string' ? normalizeChannelTags(data.tag)[0] : '';
  if (!tag || tag !== data.tag || (data.direction !== 'up' && data.direction !== 'down')) {
    return json(res, 400, { error: 'invalid request' });
  }

  const moved = moveTagOrder(data.tag, data.direction);
  json(res, 200, { ok: true, moved });
}

export async function handleDeleteTag(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!requireAdminApi(req, res)) return;
  if (!checkCsrf(req, res)) return;

  const data = await readJsonObject(req, res);
  if (!data) return;

  const tag = typeof data.tag === 'string' ? normalizeChannelTags(data.tag)[0] : '';
  if (!tag || tag !== data.tag) return json(res, 400, { error: 'invalid request' });

  const deleted = deleteTag(data.tag);
  json(res, 200, { ok: true, deleted, tag: data.tag });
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

export async function handleAdminSetUserRole(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const session = requireAdminApi(req, res);
  if (!session) return;
  if (!checkCsrf(req, res)) return;

  const data = await readJsonObject(req, res);
  if (!data) return;

  if (
    typeof data.userId !== 'number' ||
    !Number.isInteger(data.userId) ||
    (data.role !== 'user' && data.role !== 'admin')
  ) {
    return json(res, 400, { error: 'invalid request' });
  }

  if (data.userId === session.userId && data.role !== 'admin') {
    return json(res, 403, { error: 'cannot change your own admin role' });
  }

  const saved = setUserRole(data.userId, data.role);
  json(res, 200, { ok: true, saved });
}
