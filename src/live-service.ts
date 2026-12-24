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
    res.setHeader('Cache-Control', 'no-store');
    try {
      const session = getOptionalSession(req);
      const hls = /^\/protected_live\/hls\/([1-9]\d*)\/(index|init|segment\/([1-9]\d*))$/.exec(
        req.url ?? '',
      );
      if (
        session &&
        hls &&
        req.method === 'GET' &&
        Number.isSafeInteger(Number(hls[1])) &&
        Number.isSafeInteger(Number(hls[3] ?? 0))
      ) {
        const resource = hls[3] ? 'segment' : hls[2];
        const result = worker.hls(Number(hls[1]), resource, Number(hls[3] ?? 0));
        if (!('boxes' in result) || !result.boxes) {
          if (result.status === 503) res.setHeader('Retry-After', '3');
          res.writeHead(result.status);
          return res.end();
        }
        const timer = setTimeout(() => res.destroy(), 9000);
        res.once('close', () => clearTimeout(timer));
        res.writeHead(200, {
          'Content-Type': resource === 'index' ? 'application/vnd.apple.mpegurl' : 'video/mp4',
          'Content-Length': result.boxes.reduce((size, box) => size + box.length, 0),
        });
        for (const box of result.boxes) res.write(box);
        return res.end();
      }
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
      // Allow for a 5s SQLite busy wait before the 15s disconnect deadline.
      const timer = setInterval(() => {
        try {
          if (getSession(session.sid)) return;
        } catch {
          // Fail closed if the database becomes unavailable.
        }
        res.destroy();
      }, 5_000);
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
