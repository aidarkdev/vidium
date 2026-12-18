import { getChannelById } from '../catalog/channels.ts';
import { getVideoByUid, type VideoRow } from '../catalog/video.ts';

export type MediaKind = 'video' | 'audio';
export type ViewerMode = 'user' | 'guest';

export function isGuestVisibleChannel(channelId: number | null): boolean {
  if (channelId === null) return false;
  const channel = getChannelById(channelId);
  return channel?.guestVisible === true;
}

export function getGuestVisibleVideo(uid: string): VideoRow | undefined {
  const video = getVideoByUid(uid);
  if (!video || !isGuestVisibleChannel(video.channelId)) return undefined;
  return video;
}

export function canGuestAccessVideo(uid: string, kind: MediaKind): boolean {
  const video = getGuestVisibleVideo(uid);
  if (!video) return false;
  return kind === 'video' ? video.videoStatus === 'ready' : video.audioStatus === 'ready';
}
