import { bakeFeedPage } from '../parts/feed-page/baker.ts';
import { bakeFeedCardPager } from '../parts/feed-card-pager/baker.ts';
import type { ViewerMode } from '../lib/guest-access.ts';
import { mountScript, renderPartPage } from './part-page.ts';

interface FeedRenderContext {
  lang: string;
  params: Record<string, string>;
  isAdmin: boolean;
  sidebarMode?: 'channels' | 'tags';
  page?: number;
  viewerMode?: ViewerMode;
  showPolitics?: boolean;
}

export function renderFeedPage(ctx: FeedRenderContext): string {
  const page = bakeFeedPage(ctx);
  const pager = bakeFeedCardPager({
    id: 'feed-card-pager',
    lang: ctx.lang,
    page: ctx.page,
    activeTag: ctx.params.tag ?? 'all',
    viewerMode: ctx.viewerMode,
    showPolitics: ctx.showPolitics,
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
