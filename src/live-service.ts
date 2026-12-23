import { chmodSync, existsSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { getSession } from './lib/auth/sessions.ts';
import { getOptionalSession } from './lib/http.ts';
import { createLiveWorker } from './live-worker.ts';

export function liveServers(worker: ReturnType<typeof createLiveWorker>) {
  const control = createServer((req, res) => {
    try {
      const match = /^\/select\/([1-9]\d*)$/.exec(req.url ?? '');
      const generation =
        req.method === 'POST' &&
        match &&
        worker.select(Number(match[1]), Number(req.headers['x-deadline']));
      if (generation) res.writeHead(200, { 'X-Generation': generation });
      else res.writeHead(409);
      res.end();
    } catch {
      res.writeHead(503);
      res.end();
    }
  });
  const data = createServer((req, res) => {
    try {
      const session = getOptionalSession(req);
      const match = /^\/protected_live\/([1-9]\d*)$/.exec(req.url ?? '');
      if (!session || !match || req.method !== 'GET') {
        res.writeHead(403, { 'Cache-Control': 'no-store' });
        return res.end();
      }
      const joined = worker.join(Number(match[1]), res);
      if (joined === null) return;
      if (!joined) {
        res.writeHead(409, { 'Cache-Control': 'no-store' });
        return res.end();
      }
      // Leave a second for timer scheduling and nginx to close within 15s.
      const timer = setInterval(() => {
        try {
          if (getSession(session.sid)) return;
        } catch {
          // Fail closed if the database becomes unavailable.
        }
        res.destroy();
      }, 14_000);
      res.once('close', () => clearInterval(timer));
    } catch {
      res.destroy();
    }
  });
  return { control, data };
}

if (import.meta.main) {
  const { LIVE_SOCKET, LISTEN_PID, LISTEN_FDS } = process.env;
  if (!LIVE_SOCKET || LISTEN_PID !== String(process.pid) || LISTEN_FDS !== '1') {
    throw new Error('Expected one systemd control socket');
  }
  delete process.env.LISTEN_PID;
  delete process.env.LISTEN_FDS;
  delete process.env.LISTEN_FDNAMES;
  const worker = createLiveWorker();
  const { control, data } = liveServers(worker);
  process.on('SIGTERM', () => worker.stop());
  process.on('SIGINT', () => worker.stop());
  const path = `${LIVE_SOCKET}.data`;
  // Only the lock owner can remove the socket left by an unclean exit.
  if (existsSync(path)) unlinkSync(path);
  data.listen({ path }, () => {
    chmodSync(path, 0o660);
    control.listen({ fd: 3 }, () => console.log('live service ready'));
  });
  const status = await worker.done;
  for (const server of [control, data]) {
    server.close();
    server.closeAllConnections();
  }
  if (status === 'error') process.exitCode = 1;
}
