import type { VideoEntry } from './video-types.ts';
import {
  ingestVideos,
  type ChannelDownloadSettings,
  type IngestionDependencies,
} from './ingestion.ts';

export interface RssChannel extends ChannelDownloadSettings {
  id: number;
  youtubeChannelId: string;
}

export interface PollDependencies {
  getRssChannels(): RssChannel[];
  error(...args: unknown[]): void;
  sleep(ms: number): Promise<void>;
}

export interface RssReaderDependencies extends IngestionDependencies, PollDependencies {
  fetchFeed(youtubeChannelId: string): Promise<VideoEntry[]>;
  updateLastCrawled(channelId: number): void;
}

const RSS_CHANNEL_DELAY_MS = 1500;

export async function pollRss(
  dependencies: RssReaderDependencies,
  shouldStop: () => boolean,
): Promise<void> {
  const channels = dependencies.getRssChannels();
  for (let index = 0; index < channels.length; index++) {
    if (shouldStop()) break;
    const channel = channels[index];
    try {
      const entries = await dependencies.fetchFeed(channel.youtubeChannelId);
      ingestVideos(dependencies, entries, {
        type: 'channel',
        channelId: channel.id,
        settings: channel,
      });
      dependencies.updateLastCrawled(channel.id);
    } catch (err) {
      dependencies.error(`RSS poll failed for channel ${channel.id}:`, err);
    }
    if (!shouldStop() && index < channels.length - 1) {
      await dependencies.sleep(RSS_CHANNEL_DELAY_MS);
    }
  }
}
