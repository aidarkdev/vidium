import { lstatSync, unlinkSync } from 'node:fs';

export function checkMediaFile(path: string): void {
  const file = lstatSync(path);
  if (!file.isFile()) throw new Error('expected a regular media file');
  if (file.size === 0) {
    // yt-dlp may otherwise skip this destination on the next attempt.
    unlinkSync(path);
    throw new Error('empty media file');
  }
}
