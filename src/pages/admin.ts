import { bakeAdminPage } from '../parts/admin-page/baker.ts';
import { mountScript, renderPartPage } from './part-page.ts';

interface AdminRenderContext {
  lang: string;
  currentUserId: number;
  isAdmin: boolean;
  showPolitics?: boolean;
}

export function renderAdminPage(ctx: AdminRenderContext): string {
  const page = bakeAdminPage({
    lang: ctx.lang,
    currentUserId: ctx.currentUserId,
  });

  return renderPartPage({
    lang: ctx.lang,
    isAdmin: ctx.isAdmin,
    showPolitics: ctx.showPolitics,
    baked: { [page.id]: page.state },
    body: mountScript('/parts/admin-page/index.js', page.id),
  });
}
