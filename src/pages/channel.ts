import { bakeChannelPage } from '../parts/feed-page/baker.ts';
import { type FeedRenderContext, renderFeedLayout } from './feed.ts';

export function renderChannelPage(ctx: FeedRenderContext): string | undefined {
  const page = bakeChannelPage(ctx);
  if (!page.ok) return undefined;
  return renderFeedLayout(ctx, page, {
    id: `channel-card-pager-${page.state.activeChannelId}`,
  });
}
