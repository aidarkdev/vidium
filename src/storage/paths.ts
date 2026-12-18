import { join } from 'node:path';

export const downloadKinds = ['video', 'audio', 'thumb'] as const;
type MediaKind = (typeof downloadKinds)[number] | 'cinema';

const layout = {
  video: { dir: 'videos', ext: '.mp4' },
  audio: { dir: 'audio', ext: '.m4a' },
  thumb: { dir: 'thumbs', ext: '.jpg' },
  cinema: { dir: 'cinema', ext: '.mp4' },
} as const;

export function mediaDirectory(root: string, kind: MediaKind): string {
  return join(root, layout[kind].dir);
}

export function mediaExtension(kind: MediaKind): string {
  return layout[kind].ext;
}

// Callers supply a validated source ID, or a UID for Cinema.
export function mediaPath(root: string, kind: MediaKind, id: string): string {
  return join(root, layout[kind].dir, id + layout[kind].ext);
}

export function mediaRedirect(kind: MediaKind, id: string): string {
  const { dir, ext } = layout[kind];
  return `/protected_media/${dir}/${id}${ext}`;
}
