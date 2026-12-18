import type { VideoEntry } from '../lib/video-queries.ts';
import type { ChannelDownloadSettings, WorkerRuntimeDependencies } from '../worker-types.ts';

export type IngestionDependencies = Pick<
  WorkerRuntimeDependencies,
  'insertVideos' | 'enqueue' | 'setVideoStatus' | 'setAudioStatus'
>;

type Source =
  | { type: 'manual'; channelId: number; beforeCommit: (inserted: boolean) => undefined }
  | { type: 'channel'; channelId: number; settings: ChannelDownloadSettings | undefined };

export function ingestVideos(
  dependencies: IngestionDependencies,
  entries: VideoEntry[],
  source: Source,
): string[] {
  return dependencies.insertVideos(entries, source.channelId, source.type, (inserted) => {
    for (const youtubeId of inserted) {
      dependencies.enqueue('download_thumbnail', { youtubeId });
    }

    if (source.type === 'manual') return source.beforeCommit(inserted.length > 0);
    if (!source.settings) return;
    for (const youtubeId of inserted) {
      if (source.settings.autoDownloadVideo) {
        dependencies.setVideoStatus(youtubeId, 'queued');
        dependencies.enqueue('download_video', { youtubeId });
      }
      if (source.settings.autoDownloadAudio) {
        dependencies.setAudioStatus(youtubeId, 'queued');
        dependencies.enqueue('download_audio', { youtubeId });
      }
    }
  });
}
