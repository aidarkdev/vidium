import type { IncomingMessage, ServerResponse } from 'node:http';
import { config } from '../config.ts';
import {
  cinemaFileReady,
  cinemaPath,
  createCinemaVideo,
  deleteCinemaVideo,
  getCinemaVideo,
} from '../lib/cinema.ts';
import {
  checkCsrf,
  getOptionalSession,
  getQuery,
  html,
  json,
  NO_STORE,
  notFound,
  readJsonObject,
  requireAdminApi,
  requireSession,
} from '../lib/http.ts';
import { isValidUid } from '../lib/validation.ts';
import { mediaRedirect } from '../storage/paths.ts';
import { renderCinemaPage } from '../pages/cinema.ts';
import { renderPlayerPage } from '../pages/player.ts';

export function handleCinema(req: IncomingMessage, res: ServerResponse): void {
  const session = requireSession(req, res);
  if (!session) return;
  html(
    res,
    renderCinemaPage({
      lang: session.data.lang ?? config.DEFAULT_LANG,
      isAdmin: session.role === 'admin',
      showPolitics: session.data.showPolitics,
      page: Number(getQuery(req).page),
    }),
  );
}

export function handleCinemaPlayer(
  req: IncomingMessage,
  res: ServerResponse,
  params: Record<string, string>,
): void {
  const session = requireSession(req, res);
  if (!session) return;
  const page = renderPlayerPage({
    kind: 'video',
    cinema: true,
    lang: session.data.lang ?? config.DEFAULT_LANG,
    isAdmin: session.role === 'admin',
    showPolitics: session.data.showPolitics,
    params,
  });
  if (!page) return notFound(res);
  html(res, page);
}

export function handleCinemaMedia(
  req: IncomingMessage,
  res: ServerResponse,
  params: Record<string, string>,
): void {
  const uid = params.id ?? '';
  if (!getOptionalSession(req) || !getCinemaVideo(uid) || !cinemaFileReady(uid))
    return notFound(res);
  res.writeHead(200, {
    'Content-Type': 'video/mp4',
    'Cache-Control': NO_STORE,
    'X-Accel-Redirect': mediaRedirect('cinema', uid),
  });
  res.end();
}

async function mutation(
  req: IncomingMessage,
  res: ServerResponse,
  deleting: boolean,
): Promise<void> {
  if (!requireAdminApi(req, res) || !checkCsrf(req, res)) return;
  const body = await readJsonObject(req, res);
  if (!body) return;
  if (Object.keys(body).length !== 1) return json(res, 400, { error: 'invalid_input' });
  try {
    if (deleting) {
      if (!isValidUid(body.uid)) return json(res, 400, { error: 'invalid_input' });
      deleteCinemaVideo(body.uid);
      json(res, 200, { ok: true });
    } else {
      const title = typeof body.title === 'string' ? body.title.trim() : '';
      if (!title || title.length > 300) return json(res, 400, { error: 'invalid_input' });
      const video = createCinemaVideo(title);
      json(res, 201, { ...video, expectedPath: cinemaPath(video.uid) });
    }
  } catch (error) {
    console.error('cinema mutation failed', error);
    json(res, 500, { error: 'cinema_failed' });
  }
}

export const handleCinemaCreate = (req: IncomingMessage, res: ServerResponse) =>
  mutation(req, res, false);
export const handleCinemaDelete = (req: IncomingMessage, res: ServerResponse) =>
  mutation(req, res, true);
