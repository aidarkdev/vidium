import { lstatSync, unlinkSync } from 'node:fs';
import { isValidVideoId } from '../lib/validation.ts';
import type { DownloadType, VideoPayload } from '../queue/types.ts';
import { refreshChapters } from './chapters.ts';
import { runAudioDownload, type AudioDependencies } from './audio.ts';
import { runThumbnailDownload, type ThumbnailDependencies } from './thumbnail.ts';
import { runVideoDownload, type VideoDependencies } from './video.ts';

export type DownloadDependencies = VideoDependencies &
  AudioDependencies &
  ThumbnailDependencies & {
    isMediaReady(youtubeId: string, kind: 'video' | 'audio'): boolean;
  };

type DownloadJob = VideoPayload & { type: DownloadType };

export async function processDownload(
  dependencies: DownloadDependencies,
  { type, youtubeId }: DownloadJob,
): Promise<void> {
  if (!isValidVideoId(youtubeId)) throw new Error('invalid video ID');
  // A forced stop can interrupt chapter lookup after publication, including audio remux.
  if (type === 'download_video' || type === 'download_audio') {
    const video = type === 'download_video';
    const path = video ? `videos/${youtubeId}.mp4` : `audio/${youtubeId}.m4a`;
    const destination = `${dependencies.mediaDir}/${path}`;
    const file = lstatSync(destination, { throwIfNoEntry: false });
    if (file?.isFile()) {
      // yt-dlp may skip an existing destination, even if it is empty.
      if (file.size === 0) unlinkSync(destination);
      else if (dependencies.isMediaReady(youtubeId, video ? 'video' : 'audio')) {
        return refreshChapters(dependencies, youtubeId);
      }
    }
  }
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
