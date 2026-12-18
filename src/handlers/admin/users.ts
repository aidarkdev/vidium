import type { IncomingMessage, ServerResponse } from 'node:http';
import { checkCsrf, json, readJsonObject, requireAdminApi } from '../../lib/http.ts';
import { setUserRole } from '../../lib/auth/auth.ts';

export async function handleAdminSetUserRole(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const session = requireAdminApi(req, res);
  if (!session) return;
  if (!checkCsrf(req, res)) return;

  const data = await readJsonObject(req, res);
  if (!data) return;

  if (
    typeof data.userId !== 'number' ||
    !Number.isInteger(data.userId) ||
    (data.role !== 'user' && data.role !== 'admin')
  ) {
    return json(res, 400, { error: 'invalid request' });
  }

  if (data.userId === session.userId && data.role !== 'admin') {
    return json(res, 403, { error: 'cannot change your own admin role' });
  }

  const saved = setUserRole(data.userId, data.role);
  json(res, 200, { ok: true, saved });
}
