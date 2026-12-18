import { insertChannel } from './channels.ts';
import { normalizeChannelTags } from './tags.ts';
import { immediate } from '../lib/db.ts';
import { enqueue } from '../queue/repository.ts';

export function addChannel(
  { name, tab }: { name: string; tab?: string },
  tags: string,
  displayName: string,
) {
  const canonicalUrl = `https://www.youtube.com/@${name}`;
  const normalizedTags = normalizeChannelTags(tags);
  const label = displayName.trim();
  const targets = [canonicalUrl];
  if (tab === 'streams') targets.push(`${canonicalUrl}/streams`);

  return immediate(() => {
    const channelId = insertChannel(name, canonicalUrl, normalizedTags, label);
    if (channelId === undefined) return { status: 'exists' } as const;
    for (const url of targets) enqueue('crawl_channel', { channelId, url });
    return { status: 'added', channelId } as const;
  });
}
