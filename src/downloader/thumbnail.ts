import { randomBytes } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';
import { mediaPath } from '../storage/paths.ts';

export interface ThumbnailDependencies {
  mediaDir: string;
  fetch: typeof fetch;
}

export async function runThumbnailDownload(dependencies: ThumbnailDependencies, youtubeId: string) {
  const destination = mediaPath(dependencies.mediaDir, 'thumb', youtubeId);
  const file = lstatSync(destination, { throwIfNoEntry: false });
  if (file?.isFile() && file.size > 0) return;

  const url = `https://i.ytimg.com/vi/${youtubeId}/mqdefault.jpg`;
  let response: FetchResponse;
  try {
    response = await dependencies.fetch(url, { signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new Error('thumbnail fetch failed');
  }
  if (!response.ok) throw new Error(`thumbnail fetch failed: ${response.status} for ${youtubeId}`);
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch {
    throw new Error('thumbnail read failed');
  }
  if (!bytes.length) throw new Error('empty thumbnail');

  const temporary = `${destination}.${randomBytes(8).toString('hex')}.part`;
  try {
    await writeFile(temporary, bytes);
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
}
