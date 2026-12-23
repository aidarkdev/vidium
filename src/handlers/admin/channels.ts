import type { IncomingMessage, ServerResponse } from 'node:http';
import { checkCsrf, json, readJsonObject, requireAdminApi } from '../../lib/http.ts';
import { addChannel } from '../../catalog/add-channel.ts';
import { MANUAL_CHANNEL_ID } from '../../catalog/manual-channel.ts';
import { liveSettings, saveLiveHeight, setChannelLiveEnabled } from '../../catalog/live.ts';
import { parseChannelUrl } from '../../lib/validation.ts';
import { deleteTag, moveTag as moveTagOrder, normalizeChannelTags } from '../../catalog/tags.ts';
import {
  moveChannel as moveChannelOrder,
  setChannelAutoDownload,
  setChannelDisplayName,
  setChannelGuestVisible,
  setChannelRssEnabled,
  setChannelTags,
} from '../../catalog/channels.ts';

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

export async function handleSetChannelLiveEnabled(req: IncomingMessage, res: ServerResponse) {
  if (!requireAdminApi(req, res) || !checkCsrf(req, res)) return;
  const data = await readJsonObject(req, res);
  if (!data) return;
  const { channelId, enabled } = data;
  if (
    Object.keys(data).length !== 2 ||
    !isEditableChannelId(channelId) ||
    !Number.isSafeInteger(channelId) ||
    typeof enabled !== 'boolean'
  ) {
    return json(res, 400, { error: 'invalid request' });
  }
  if (!setChannelLiveEnabled(channelId, enabled)) {
    return json(res, 404, { error: 'channel not found' });
  }
  json(res, 200, { ok: true, enabled, actualHeight: liveSettings().actualHeight });
}

export async function handleSetLiveSettings(req: IncomingMessage, res: ServerResponse) {
  if (!requireAdminApi(req, res) || !checkCsrf(req, res)) return;
  const data = await readJsonObject(req, res);
  if (!data) return;
  const { maxHeight } = data;
  if (Object.keys(data).length !== 1 || (maxHeight !== 360 && maxHeight !== 480)) {
    return json(res, 400, { error: 'invalid request' });
  }
  saveLiveHeight(maxHeight);
  json(res, 200, { ok: true, maxHeight });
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
