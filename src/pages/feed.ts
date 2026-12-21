import {
  bakeFeedPage,
  type FeedBakeContext,
  type SuccessfulPageBake,
} from '../parts/feed-page/baker.ts';
import { bakeFeedCardPager } from '../parts/feed-card-pager/baker.ts';
import { mountScript, renderPartPage } from './part-page.ts';

export interface FeedRenderContext extends FeedBakeContext {
  isAdmin: boolean;
  page?: number;
  showPolitics?: boolean;
}

export function renderFeedPage(ctx: FeedRenderContext): string {
  return renderFeedLayout(ctx, bakeFeedPage(ctx), {
    id: 'feed-card-pager',
    showPolitics: ctx.showPolitics,
  });
}

export function renderFeedLayout(
  ctx: FeedRenderContext,
  page: SuccessfulPageBake,
  options: { id: string; showPolitics?: boolean },
): string {
  const pager = bakeFeedCardPager({
    ...options,
    lang: ctx.lang,
    page: ctx.page,
    activeTag: page.state.activeTag,
    activeChannelId: page.state.activeChannelId,
    viewerMode: ctx.viewerMode,
  });

  return renderPartPage({
    lang: ctx.lang,
    isAdmin: ctx.isAdmin,
    isGuest: ctx.viewerMode === 'guest',
    showPolitics: ctx.showPolitics,
    baked: { [page.id]: page.state, [pager.id]: pager.state },
    mainClass: 'feed-main',
    bodyClass: 'feed-layout',
    /**
     * MacroState contract:
     * - mirrors: editMode <- nav-controls.sidebarEdit
     */
    body: `${mountScript('/parts/feed-page/index.js', page.id, {
      subscribe: { editMode: 'nav-controls.sidebarEdit' },
    })}
      ${mountScript('/parts/feed-card-pager/index.js', pager.id)}`,
  });
}
