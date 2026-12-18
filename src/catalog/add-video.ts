import { MANUAL_CHANNEL_ID } from '../lib/channel.ts';
import { isValidVideoId } from '../lib/validation.ts';
import type { VideoEntry } from '../lib/video-queries.ts';
import type { WorkerRuntimeDependencies } from '../worker-types.ts';
import { ingestVideos, type IngestionDependencies } from './ingestion.ts';

type MetadataDependencies = IngestionDependencies &
  Pick<WorkerRuntimeDependencies, 'videoExists' | 'fetchMeta' | 'completeMetadata'>;

export async function runMetadata(deps: MetadataDependencies, jobId: number, youtubeId: unknown) {
  if (!isValidVideoId(youtubeId)) throw new Error('invalid video ID');
  if (deps.videoExists(youtubeId)) {
    deps.completeMetadata(jobId, 'exists');
    return;
  }

  let meta: VideoEntry;
  try {
    meta = await deps.fetchMeta(youtubeId);
    if (meta.youtubeId !== youtubeId || !meta.title.trim()) throw new Error('invalid metadata');
  } catch (error) {
    if (!deps.videoExists(youtubeId)) throw error;
    deps.completeMetadata(jobId, 'exists');
    return;
  }
  // RSS can win during fetch. Commit the actual outcome alongside the thumbnail.
  ingestVideos(deps, [meta], {
    type: 'manual',
    channelId: MANUAL_CHANNEL_ID,
    beforeCommit: (inserted) => {
      deps.completeMetadata(jobId, inserted ? 'added' : 'exists');
    },
  });
}
