import type { IncomingMessage, ServerResponse } from 'node:http';
import { config } from '../config.ts';
import { html, requireSession } from '../lib/http.ts';
import { renderLivePage } from '../pages/live.ts';

export function handleLive(req: IncomingMessage, res: ServerResponse) {
  const session = requireSession(req, res);
  if (!session) return;
  html(
    res,
    renderLivePage({
      lang: session.data.lang ?? config.DEFAULT_LANG,
      isAdmin: session.role === 'admin',
      showPolitics: session.data.showPolitics,
    }),
  );
}
