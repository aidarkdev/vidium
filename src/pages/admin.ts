import { bakeAdminPage } from '../parts/admin-page/baker.ts';
import { bakeAdminWorker } from '../parts/admin-worker/baker.ts';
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
  const worker = bakeAdminWorker(ctx.lang);

  return renderPartPage({
    lang: ctx.lang,
    isAdmin: ctx.isAdmin,
    showPolitics: ctx.showPolitics,
    baked: { [page.id]: page.state, [worker.id]: worker.state },
    // admin-page owns the sole worker mount point between disk status and Shorts Cleaner.
    body: mountScript('/parts/admin-page/index.js', page.id),
  });
}
