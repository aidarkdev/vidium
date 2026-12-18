import type { PollDependencies } from './rss-reader.ts';

export interface ShortsCleanerDependencies extends PollDependencies {
  mediaDir: string;
  shortsCleanerEnabled(): boolean;
  fetchShortsFeed(youtubeChannelId: string): Promise<string[]>;
  markShorts(channelId: number, ids: string[]): void;
  prepareShortCleanup(): Set<string>;
  removeShortFiles(
    mediaDir: string,
    ids: Set<string>,
    stillEnabled: () => boolean,
    onError: (...args: unknown[]) => void,
    isDownloadActive: (youtubeId: string) => boolean,
  ): Promise<Set<string>>;
  finishShortCleanup(ids: Set<string>): void;
}

const CHANNEL_DELAY_MS = 1500;

export async function pollShorts(
  dependencies: ShortsCleanerDependencies,
  shouldStop: () => boolean,
  isDownloadActive: (youtubeId: string) => boolean,
): Promise<void> {
  if (shouldStop() || !dependencies.shortsCleanerEnabled()) return;
  const channels = dependencies.getRssChannels();
  for (let index = 0; index < channels.length; index++) {
    if (shouldStop() || !dependencies.shortsCleanerEnabled()) return;
    const channel = channels[index];
    // Configuration may have changed since this pass took its channel snapshot.
    if (
      !dependencies
        .getRssChannels()
        .some(
          (current) =>
            current.id === channel.id && current.youtubeChannelId === channel.youtubeChannelId,
        )
    )
      continue;
    if (/^UC[A-Za-z0-9_-]{22}$/.test(channel.youtubeChannelId)) {
      try {
        const ids = await dependencies.fetchShortsFeed(channel.youtubeChannelId);
        if (shouldStop() || !dependencies.shortsCleanerEnabled()) return;
        dependencies.markShorts(channel.id, ids);
      } catch (error) {
        dependencies.error(`Shorts poll failed for channel ${channel.id}:`, error);
      }
    } else {
      dependencies.error(
        `Skipping Shorts poll for channel ${channel.id}: invalid YouTube channel ID`,
      );
    }
    if (index < channels.length - 1 && !shouldStop() && dependencies.shortsCleanerEnabled()) {
      await dependencies.sleep(CHANNEL_DELAY_MS);
    }
  }
  // Durable markers are processed even when an individual feed failed.
  const running = () => !shouldStop() && dependencies.shortsCleanerEnabled();
  if (!running()) return;
  const ids = dependencies.prepareShortCleanup();
  for (const id of ids) if (isDownloadActive(id)) ids.delete(id);
  if (!ids.size) return;
  const cleaned = await dependencies.removeShortFiles(
    dependencies.mediaDir,
    ids,
    running,
    dependencies.error,
    isDownloadActive,
  );
  // The scan yields between directories and files, including for IDs with no files yet.
  for (const id of cleaned) if (isDownloadActive(id)) cleaned.delete(id);
  if (cleaned.size && running()) dependencies.finishShortCleanup(cleaned);
}
