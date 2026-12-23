import type { ServerResponse } from 'node:http';
import { createInterface } from 'node:readline';
import { canSwitch } from './catalog/live.ts';
import { MANUAL_CHANNEL_ID } from './catalog/manual-channel.ts';
import { config } from './config.ts';
import { LiveBuffer } from './infrastructure/live-buffer.ts';
import { remuxSource, resolveSource } from './infrastructure/live-source.ts';
import { db, immediate } from './lib/db.ts';
import { acquireWorkerLock } from './queue/worker-lock.ts';

const channel = db.prepare(`SELECT url, max_height FROM channels CROSS JOIN live_settings
  WHERE channels.id = ? AND channels.id != ? AND live_enabled = 1`);
const begin = db.prepare(`UPDATE live_state SET generation = generation + 1, channel_id = ?,
  status = 'starting', title = NULL, actual_height = NULL, player_active_at = NULL,
  worker_fresh_until = ? WHERE id = 1 RETURNING generation`);
const activity = db.prepare(`SELECT player_active_at FROM live_state WHERE generation = ?
  AND EXISTS (SELECT 1 FROM channels WHERE id = channel_id AND live_enabled = 1)`);
const refresh = db.prepare('UPDATE live_state SET worker_fresh_until = ? WHERE generation = ?');
const publish = db.prepare(`UPDATE live_state SET status = ?, title = ?, actual_height = ?,
  worker_fresh_until = ? WHERE generation = ? AND status IN ('starting', 'live')`);
const clear = db.prepare(`UPDATE live_state SET status = ?, channel_id = NULL, title = NULL,
  actual_height = NULL, player_active_at = NULL, worker_fresh_until = NULL WHERE generation = ?`);

interface Selection {
  id: number;
  url: string;
  limit: number;
  generation: number;
  accepted: number;
  controller: AbortController;
  buffer: LiveBuffer;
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
  let complete: (status: 'idle' | 'error') => void;
  const done = new Promise<'idle' | 'error'>((resolve) => {
    complete = resolve;
  });

  function cancel() {
    selected?.buffer.close();
    selected?.controller.abort();
    selected = undefined;
  }

  function stop(status: 'idle' | 'error' = 'idle') {
    if (stopping) return done;
    stopping = true;
    clearInterval(timer);
    const generation = selected?.generation;
    cancel();
    try {
      if (generation !== undefined) clear.run(status, generation);
    } catch {
      status = 'error';
    }
    void Promise.resolve(running).then(() => {
      lock.close();
      complete(status);
    });
    return done;
  }

  function current(item: Selection) {
    if (selected !== item) return false;
    if (active(item)) return true;
    stop();
    return false;
  }

  const timer = setInterval(() => {
    try {
      if (!selected) {
        if (Date.now() - started >= 60_000) stop();
      } else if (current(selected)) refresh.run(Date.now() + 5000, selected.generation);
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
        const source = await resolve(item.url, item.limit, controller.signal);
        if (!current(item)) continue;
        let ready = false;
        await remux(source, controller.signal, (chunk) => {
          if (!current(item)) return;
          buffer.push(chunk);
          const canJoin = buffer.canJoin;
          if (ready === canJoin) return;
          ready = canJoin;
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
          stop();
        }
      } catch {
        if (selected === item) stop('error');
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
      if (selected?.id === id && active(selected)) return selected;
      const accepted = Date.now();
      const generation = begin.get(id, accepted + 5000)?.generation as number;
      return {
        id,
        generation,
        accepted,
        url: row.url as string,
        limit: row.max_height as number,
        controller: new AbortController(),
        buffer: new LiveBuffer(),
      };
    });
    if (!next) return null;
    if (selected === next) {
      selected.accepted = Date.now();
    } else {
      cancel();
      selected = next;
      running ??= run();
    }
    return next.generation;
  }

  function join(generation: number, res: ServerResponse) {
    if (!selected || selected.generation !== generation || !current(selected)) return 0;
    return selected.buffer.join(res);
  }

  return { select, join, stop, done };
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
