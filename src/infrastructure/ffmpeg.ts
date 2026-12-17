import { chmod, rename, rm, stat } from 'node:fs/promises';
import { runProcess } from './process.ts';

/** Replace fragmented DASH audio atomically, retaining the original AAC packets. */
export async function remuxAudio(destination: string): Promise<void> {
  const temporary = `${destination}.remux`;
  try {
    const source = await stat(destination);
    await runProcess(
      'ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        '-y',
        '-i',
        destination,
        '-map',
        '0:a:0',
        '-c:a',
        'copy',
        '-movflags',
        '+faststart',
        '-f',
        'mp4',
        temporary,
      ],
      { timeoutMs: 30 * 60_000, maxStdoutBytes: 64 * 1024 },
    );
    if ((await stat(temporary)).size === 0) throw new Error('ffmpeg produced empty audio');
    await chmod(temporary, source.mode & 0o777);
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
}
