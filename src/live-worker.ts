import type { ServerResponse } from 'node:http';
import { createInterface } from 'node:readline';
import timers from 'node:timers/promises';
import { canSwitch } from './catalog/live.ts';
import { MANUAL_CHANNEL_ID } from './catalog/manual-channel.ts';
import { config } from './config.ts';
import { LiveBuffer } from './infrastructure/live-buffer.ts';
import { LiveHlsOutput } from './infrastructure/live-hls-output.ts';
import { remuxSource, resolveSource } from './infrastructure/live-source.ts';
import { db, immediate } from './lib/db.ts';
import { acquireWorkerLock } from './queue/worker-lock.ts';

const channel = db.prepare(`SELECT url, max_height,
  (SELECT youtube_id FROM channel_live_status WHERE channel_id = channels.id AND status = 'live') AS video
  FROM channels CROSS JOIN live_settings
  WHERE channels.id = ? AND channels.id != ? AND live_enabled = 1`);
const begin = db.prepare(`UPDATE live_state SET generation = generation + 1, channel_id = ?,
  status = 'starting', title = NULL, actual_height = NULL, player_active_at = NULL,
  worker_fresh_until = ? WHERE id = 1 RETURNING generation`);
const activity = db.prepare(`SELECT player_active_at FROM live_state WHERE generation = ?
  AND EXISTS (SELECT 1 FROM channels WHERE id = channel_id AND live_enabled = 1)`);
const refresh = db.prepare('UPDATE live_state SET worker_fresh_until = ? WHERE generation = ?');
const publish = db.prepare(`UPDATE live_state SET status = ?, title = ?, actual_height = ?,
  worker_fresh_until = ? WHERE generation = ? AND status IN ('starting', 'live', 'reconnecting')`);
const reconnect = db.prepare(`UPDATE live_state SET generation = generation + 1,
  status = 'reconnecting', actual_height = NULL, worker_fresh_until = ?
  WHERE generation = ? RETURNING generation`);
const offline = db.prepare(`INSERT INTO channel_live_status
  (channel_id,status,check_started_at,checked_at) VALUES (?,'offline',?,?)
  ON CONFLICT(channel_id) DO UPDATE SET status='offline', checked_at=excluded.checked_at,
    youtube_id=NULL, title=NULL WHERE youtube_id IS NULL OR youtube_id=?`);
const clear = db.prepare(`UPDATE live_state SET status = ?, channel_id = NULL, title = NULL,
  actual_height = NULL, player_active_at = NULL, worker_fresh_until = NULL WHERE generation = ?`);

interface Selection {
  id: number;
  url: string;
  limit: number;
  generation: number;
  accepted: number;
  video?: string;
  retries: number;
  retryAfter?: number;
  deadline: number;
  stallAt?: number;
  controller: AbortController;
  buffer: LiveBuffer;
  output: LiveHlsOutput;
}

function active(item: Selection) {
  const row = activity.get(item.generation);
  return !!row && Date.now() - Math.max(item.accepted, Number(row.player_active_at)) < 60_000;
}

export function createLiveWorker(resolve = resolveSource, remux = remuxSource) {
  const lock = acquireWorkerLock(config.DB_PATH, 'live');
  const started = Date.now();
  let selected: Selection | undefined;
  let running: Promise<void> | undefined;
  let stopping = false;
  let timeout: unknown;
  let complete: (status: 'idle' | 'error') => void;
  const done = new Promise<'idle' | 'error'>((resolve) => {
    complete = resolve;
  });

  function cancel() {
    clearTimeout(timeout);
    selected?.buffer.close();
    selected?.controller.abort();
    selected = undefined;
  }

  function armDeadline(item: Selection) {
    timeout = setTimeout(() => {
      if (selected === item) stop('error');
    }, item.deadline - Date.now());
  }

  function stop(status: 'idle' | 'error' | 'ended' = 'idle') {
    if (stopping) return done;
    stopping = true;
    clearInterval(timer);
    const item = selected;
    cancel();
    try {
      if (item)
        immediate(() => {
          if (clear.run(status, item.generation).changes && status === 'ended') {
            const now = Date.now();
            offline.run(item.id, now, now, item.video ?? null);
          }
        });
    } catch {
      status = 'error';
    }
    void Promise.resolve(running).then(() => {
      lock.close();
      complete(status === 'error' ? 'error' : 'idle');
    });
    return done;
  }

  function current(item: Selection) {
    if (selected !== item) return false;
    if (!active(item)) stop();
    else if (Date.now() >= item.deadline) stop('error');
    else return true;
    return false;
  }

  function retry(item: Selection, reason: string, retryAfter?: number) {
    if (!current(item)) return;
    console.warn(`live generation ${item.generation}: ${reason}`);
    if (item.retries >= 4) return stop('error');
    const now = Date.now();
    const deadline = Math.min(item.deadline, now + 60_000);
    if (retryAfter && retryAfter >= deadline) return stop('error');
    const row = reconnect.get(now + 5000, item.generation);
    if (!row) return stop();
    cancel();
    selected = {
      ...item,
      retries: item.retries + 1,
      deadline,
      retryAfter,
      generation: row.generation as number,
      stallAt: undefined,
      controller: new AbortController(),
      buffer: new LiveBuffer(),
      output: new LiveHlsOutput(),
    };
    armDeadline(selected);
  }

  const timer = setInterval(() => {
    try {
      if (!selected) {
        if (Date.now() - started >= 60_000) stop();
      } else if (current(selected)) {
        if (selected.stallAt && Date.now() >= selected.stallAt) retry(selected, 'stalled');
        else refresh.run(Date.now() + 5000, selected.generation);
      }
    } catch {
      stop('error');
    }
  }, 1000);

  // Only this loop starts children. Commands can replace the pending selection
  // while the previous process group is still draining.
  async function run() {
    while (selected) {
      const item: Selection = selected;
      const { buffer, controller, generation } = item;
      try {
        if (!current(item)) return;
        if (item.retries) {
          const delay = Math.max(
            3000 * 2 ** (item.retries - 1),
            (item.retryAfter ?? 0) - Date.now(),
          );
          await timers.setTimeout(delay, undefined, {
            signal: controller.signal,
          });
          if (!current(item)) continue;
        }
        // Reserve time for a fresh source if the first attempt hangs.
        item.stallAt = Date.now() + 22_000;
        const source = await resolve(item.url, item.limit, controller.signal, item.video);
        if (!current(item)) continue;
        if (!source) {
          stop('ended');
          return;
        }
        item.video = source.id;
        item.stallAt = Math.min(
          Date.now() + 20_000,
          item.retries ? item.deadline : item.deadline - 28_000,
        );
        let ready = false;
        let stableSince = 0;
        let lastDelivery = 0;
        let deliveries = 0;
        let sequence = 0;
        await remux(source, controller.signal, (chunk) => {
          if (!current(item)) return;
          buffer.push(chunk);
          const canJoin = buffer.canJoin;
          const completed = buffer.stats.sequence;
          if (completed !== sequence) {
            sequence = completed;
            const now = Date.now();
            item.stallAt = now + 20_000;
            // Count a batch once. A gap over two normal fragment intervals breaks continuity.
            if (!ready || now - lastDelivery > 10_000) {
              stableSince = now;
              deliveries = 0;
            }
            lastDelivery = now;
            deliveries++;
            if (canJoin && deliveries >= 4 && now - stableSince >= 15_000) item.retries = 0;
          }
          if (ready === canJoin) return;
          ready = canJoin;
          if (ready) {
            clearTimeout(timeout);
            item.deadline = Infinity;
          }
          const status = ready ? 'live' : 'starting';
          const result = publish.run(
            status,
            source.title,
            source.height,
            Date.now() + 5000,
            generation,
          );
          if (!result.changes) stop();
        });
        if (selected === item) {
          buffer.finish();
          retry(item, 'eof');
        }
      } catch (error) {
        if (selected !== item) continue;
        const message = error instanceof Error ? error.message : '';
        const reason = message.endsWith('proxy_connection_failed')
          ? 'proxy'
          : message === 'url_expired'
            ? 'url_expired'
            : 'interrupted';
        const until = error instanceof Error && 'until' in error ? error.until : undefined;
        retry(item, reason, typeof until === 'number' ? until : undefined);
      }
    }
  }

  function select(id: number, deadline?: number) {
    if (stopping || !Number.isSafeInteger(id)) return null;
    const next = immediate(() => {
      // A queued socket command can outlive its caller or its discovery result.
      if (deadline !== undefined && (!(deadline > Date.now()) || !canSwitch(id))) return null;
      const row = channel.get(id, MANUAL_CHANNEL_ID);
      if (!row) return null;
      const video = typeof row.video === 'string' ? row.video : undefined;
      if (selected?.id === id && (!video || video === selected.video) && active(selected))
        return selected;
      const accepted = Date.now();
      const generation = begin.get(id, accepted + 5000)?.generation as number;
      return {
        id,
        generation,
        accepted,
        video,
        retries: 0,
        deadline: accepted + 60_000,
        url: row.url as string,
        limit: row.max_height as number,
        controller: new AbortController(),
        buffer: new LiveBuffer(),
        output: new LiveHlsOutput(),
      };
    });
    if (!next) return null;
    if (selected === next) {
      selected.accepted = Date.now();
    } else {
      cancel();
      selected = next;
      armDeadline(next);
      running ??= run().catch(() => {
        stop('error');
      });
    }
    return next.generation;
  }

  function join(generation: number, res: ServerResponse) {
    if (!selected || selected.generation !== generation || !current(selected)) return 0;
    return selected.buffer.join(res);
  }

  function hls(generation: number, resource: string, seq: number) {
    if (!selected || selected.generation !== generation || !current(selected))
      return { status: 409 };
    return selected.output.read(selected.buffer.snapshot(), generation, resource, seq);
  }

  return { select, join, hls, stop, done };
}

if (import.meta.main) {
  const worker = createLiveWorker();
  const input = createInterface({ input: process.stdin });
  process.on('SIGTERM', () => worker.stop());
  process.on('SIGINT', () => worker.stop());
  input.on('line', (line) => {
    try {
      const generation = worker.select(Number(line));
      console.log(JSON.stringify({ generation }));
    } catch {
      worker.stop('error');
    }
  });
  const status = await worker.done;
  input.close();
  process.stdin.destroy();
  if (status === 'error') process.exitCode = 1;
}
