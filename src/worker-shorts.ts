import type { WorkerRuntimeDependencies } from './worker-types.ts';

const CHANNEL_DELAY_MS = 1500;

export async function pollShorts(
  dependencies: WorkerRuntimeDependencies,
  shouldStop: () => boolean,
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
    }
    if (index < channels.length - 1 && !shouldStop() && dependencies.shortsCleanerEnabled()) {
      await dependencies.sleep(CHANNEL_DELAY_MS);
    }
  }
  // Durable markers are processed even when an individual feed failed.
  for (const id of dependencies.markedShorts()) {
    if (shouldStop() || !dependencies.shortsCleanerEnabled()) return;
    try {
      if (!dependencies.prepareShortCleanup(id)) continue;
      if (!dependencies.shortsCleanerEnabled()) return;
      await dependencies.removeShortFiles(
        dependencies.mediaDir,
        id,
        dependencies.shortsCleanerEnabled,
      );
      dependencies.finishShortCleanup(id);
    } catch (error) {
      dependencies.error(`Shorts cleanup failed for ${id}:`, error);
    }
  }
}
