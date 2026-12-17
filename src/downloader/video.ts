import { refreshChapters, type ChapterDependencies } from './chapters.ts';
import { checkMediaFile } from './output.ts';

export interface VideoDependencies extends ChapterDependencies {
  mediaDir: string;
  downloadVideo(youtubeId: string, destDir: string): Promise<number>;
  setVideoStatus(youtubeId: string, status: string): void;
  setDurationIfZero(youtubeId: string, duration: number): void;
}

export async function runVideoDownload(dependencies: VideoDependencies, youtubeId: string) {
  const directory = `${dependencies.mediaDir}/videos`;
  dependencies.setVideoStatus(youtubeId, 'downloading');
  try {
    const duration = await dependencies.downloadVideo(youtubeId, directory);
    checkMediaFile(`${directory}/${youtubeId}.mp4`);
    dependencies.setVideoStatus(youtubeId, 'ready');
    if (duration > 0) dependencies.setDurationIfZero(youtubeId, duration);
  } catch (err) {
    dependencies.setVideoStatus(youtubeId, 'none');
    throw err;
  }
  await refreshChapters(dependencies, youtubeId);
}
