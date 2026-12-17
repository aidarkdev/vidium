import type { WorkerRuntimeDependencies } from '../worker-types.ts';
import { ingestVideos } from './ingestion.ts';

export async function runChannelCrawl(
  dependencies: WorkerRuntimeDependencies,
  { channelId, url }: { channelId: number; url: string },
): Promise<void> {
  const result = await dependencies.crawlChannel(url, 1, dependencies.crawlInitial);
  ingestVideos(dependencies, result.entries, {
    type: 'channel',
    channelId,
    settings: dependencies.getChannelById(channelId),
  });
  if (result.channelYoutubeId) {
    dependencies.updateChannelYoutubeId(channelId, result.channelYoutubeId);
  }
}
