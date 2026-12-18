import type { MediaStatus } from '../catalog/video-types.ts';
import { mediaDirectory, mediaPath } from '../storage/paths.ts';
import { refreshChapters, type ChapterDependencies } from './chapters.ts';
import { checkMediaFile } from './output.ts';

export interface VideoDependencies extends ChapterDependencies {
  mediaDir: string;
  downloadVideo(youtubeId: string, destDir: string): Promise<number>;
  setVideoStatus(youtubeId: string, status: MediaStatus): void;
  setDurationIfZero(youtubeId: string, duration: number): void;
}

export async function runVideoDownload(dependencies: VideoDependencies, youtubeId: string) {
  const directory = mediaDirectory(dependencies.mediaDir, 'video');
  dependencies.setVideoStatus(youtubeId, 'downloading');
  const duration = await dependencies.downloadVideo(youtubeId, directory);
  checkMediaFile(mediaPath(dependencies.mediaDir, 'video', youtubeId));
  dependencies.setVideoStatus(youtubeId, 'ready');
  if (duration > 0) dependencies.setDurationIfZero(youtubeId, duration);
  await refreshChapters(dependencies, youtubeId);
}
