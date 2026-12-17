import { addChannel as insertChannel, normalizeChannelTags } from '../lib/channel.ts';
import { enqueue } from '../queue/repository.ts';

export function addChannel(
  { name, tab }: { name: string; tab?: string },
  tags: string,
  displayName: string,
) {
  const canonicalUrl = `https://www.youtube.com/@${name}`;
  const { id, created } = insertChannel(
    name,
    canonicalUrl,
    normalizeChannelTags(tags).join(','),
    displayName.trim(),
  );
  if (!created) return { status: 'exists' } as const;

  const targets = [canonicalUrl];
  if (tab === 'streams') targets.push(`${canonicalUrl}/streams`);
  for (const url of targets) enqueue('crawl_channel', { channelId: id, url });
  return { status: 'added', channelId: id } as const;
}
