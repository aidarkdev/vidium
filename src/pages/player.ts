import { bakePlayerPage } from '../parts/player-page/baker.ts';
import { mountScript, renderPartPage } from './part-page.ts';

interface PlayerRenderContext {
  kind: 'video' | 'audio';
  lang: string;
  params: Record<string, string>;
  isAdmin: boolean;
  isGuest?: boolean;
  showPolitics?: boolean;
  cinema?: boolean;
}

export function renderPlayerPage(ctx: PlayerRenderContext): string | undefined {
  const page = bakePlayerPage(ctx);
  if (!page.ok) return undefined;

  return renderPartPage({
    lang: ctx.lang,
    isAdmin: ctx.isAdmin,
    isGuest: ctx.isGuest ?? false,
    showPolitics: ctx.showPolitics,
    baked: { [page.id]: page.state },
    body: mountScript('/parts/player-page/index.js', page.id),
  });
}
