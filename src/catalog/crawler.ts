import type { CrawlPayload } from '../queue/types.ts';
import type { WorkerRuntimeDependencies } from '../worker-types.ts';
import { ingestVideos, type IngestionDependencies } from './ingestion.ts';

type CrawlerDependencies = IngestionDependencies &
  Pick<
    WorkerRuntimeDependencies,
    'crawlChannel' | 'crawlInitial' | 'getChannelById' | 'updateChannelYoutubeId'
  >;

export async function runChannelCrawl(
  dependencies: CrawlerDependencies,
  { channelId, url }: CrawlPayload,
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
