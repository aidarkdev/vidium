import type { CrawlPayload } from '../queue/types.ts';
import type { VideoEntry } from './video-types.ts';
import {
  ingestVideos,
  type ChannelDownloadSettings,
  type IngestionDependencies,
} from './ingestion.ts';

export interface CrawlerDependencies extends IngestionDependencies {
  crawlInitial: number;
  crawlChannel(
    channelUrl: string,
    start: number,
    end: number,
  ): Promise<{ channelYoutubeId: string; entries: VideoEntry[] }>;
  getChannelById(channelId: number): ChannelDownloadSettings | undefined;
  updateChannelYoutubeId(channelId: number, youtubeChannelId: string): void;
}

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
