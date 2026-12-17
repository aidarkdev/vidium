import { isValidVideoId } from '../lib/validation.ts';
import { runAudioDownload, type AudioDependencies } from './audio.ts';
import { runThumbnailDownload, type ThumbnailDependencies } from './thumbnail.ts';
import { runVideoDownload, type VideoDependencies } from './video.ts';

export type DownloadDependencies = VideoDependencies & AudioDependencies & ThumbnailDependencies;

type DownloadJob = {
  type: 'download_video' | 'download_audio' | 'download_thumbnail';
  youtubeId: string;
};

export async function processDownload(
  dependencies: DownloadDependencies,
  { type, youtubeId }: DownloadJob,
): Promise<void> {
  if (!isValidVideoId(youtubeId)) throw new Error('invalid video ID');
  switch (type) {
    case 'download_video':
      return runVideoDownload(dependencies, youtubeId);
    case 'download_audio':
      return runAudioDownload(dependencies, youtubeId);
    case 'download_thumbnail':
      return runThumbnailDownload(dependencies, youtubeId);
    default:
      throw new Error('unsupported download job');
  }
}
