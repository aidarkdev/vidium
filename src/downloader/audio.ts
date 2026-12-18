import type { MediaStatus } from '../catalog/video-types.ts';
import { mediaDirectory, mediaPath } from '../storage/paths.ts';
import { refreshChapters, type ChapterDependencies } from './chapters.ts';
import { checkMediaFile } from './output.ts';

export interface AudioDependencies extends ChapterDependencies {
  mediaDir: string;
  downloadAudio(youtubeId: string, destDir: string): Promise<number>;
  remuxAudio(destination: string): Promise<void>;
  setAudioStatus(youtubeId: string, status: MediaStatus): void;
  setDurationIfZero(youtubeId: string, duration: number): void;
}

export async function runAudioDownload(dependencies: AudioDependencies, youtubeId: string) {
  const directory = mediaDirectory(dependencies.mediaDir, 'audio');
  const destination = mediaPath(dependencies.mediaDir, 'audio', youtubeId);
  dependencies.setAudioStatus(youtubeId, 'downloading');
  const duration = await dependencies.downloadAudio(youtubeId, directory);
  checkMediaFile(destination);
  await dependencies.remuxAudio(destination);
  checkMediaFile(destination);
  dependencies.setAudioStatus(youtubeId, 'ready');
  if (duration > 0) dependencies.setDurationIfZero(youtubeId, duration);
  await refreshChapters(dependencies, youtubeId);
}
