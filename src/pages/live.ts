import { bakeLivePage } from '../parts/live-page/baker.ts';
import { mountScript, renderPartPage } from './part-page.ts';

export function renderLivePage(ctx: { lang: string; isAdmin: boolean; showPolitics?: boolean }) {
  const page = bakeLivePage(ctx.lang);
  return renderPartPage({
    ...ctx,
    baked: { [page.id]: page.state },
    body: mountScript('/parts/live-page/index.js', page.id),
  });
}
