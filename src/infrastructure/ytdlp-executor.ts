import { createHash } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

export const mediaSlots = ['media-1', 'media-2', 'media-3'] as const;
export type MediaSlot = (typeof mediaSlots)[number];
type Slot = 'catalog' | 'discovery' | MediaSlot;
const slots: Slot[] = ['catalog', ...mediaSlots, 'discovery'];

// Bound synchronous reads on the worker's event loop, even for a misconfigured path.
const maxCookieBytes = 8 * 1024 ** 2;

const busy = new Set<string>();

function validJar(data: Buffer): boolean {
  const lines = data.toString('utf8').split(/\r?\n/);
  if (!/^# (?:Netscape )?HTTP Cookie File$/.test(lines[0])) return false;
  let found = false;
  for (const line of lines) {
    if (!line.trim() || (line.startsWith('#') && !line.startsWith('#HttpOnly_'))) continue;
    const fields = line.replace(/^#HttpOnly_/, '').split('\t');
    if (fields.length !== 7 || line.includes('\0')) return false;
    const [domain, subdomains, path, secure, expiry, name] = fields;
    if (!domain || /\s/.test(domain) || !path.startsWith('/') || !name) return false;
    if (!['TRUE', 'FALSE'].includes(subdomains) || !['TRUE', 'FALSE'].includes(secure))
      return false;
    if (domain.startsWith('.') !== (subdomains === 'TRUE') || !/^\d*$/.test(expiry)) return false;
    found = true;
  }
  return found;
}

function readSeed(source: string, dir: string) {
  let parent: string;
  try {
    parent = realpathSync(dirname(source));
  } catch {
    return;
  }
  if (parent === dir) throw new Error('unsafe cookie source');
  try {
    const stat = lstatSync(source);
    if (!stat.isFile() || stat.size > maxCookieBytes) return;
    const data = readFileSync(source);
    if (validJar(data)) return data;
  } catch {
    // A missing or unreadable template must not disable an existing session.
  }
}

function fingerprint(generation: string, jar: Buffer) {
  return createHash('sha256').update(generation).update(jar).digest('hex');
}

function privateFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxCookieBytes) {
    throw new Error('unsafe cookie file');
  }
  chmodSync(path, 0o600);
  return readFileSync(path);
}

function replace(path: string, data: Buffer | string) {
  const tmp = `${path}.tmp`;
  if (lstatSync(tmp, { throwIfNoEntry: false })) unlinkSync(tmp);
  try {
    writeFileSync(tmp, data, { flag: 'wx', mode: 0o600 });
    renameSync(tmp, path);
  } finally {
    if (lstatSync(tmp, { throwIfNoEntry: false })) unlinkSync(tmp);
  }
}

function currentJar(path: string, generation: string) {
  const jar = privateFile(path);
  if (
    jar &&
    validJar(jar) &&
    privateFile(`${path}.sha256`)?.toString('utf8') === fingerprint(generation, jar)
  ) {
    return jar;
  }
}

function idleJar(path: string, generation: string) {
  if (busy.has(path)) return;
  try {
    return currentJar(path, generation);
  } catch {
    // An inaccessible peer is not a usable donor.
    return;
  }
}

function prepare(slot: Slot | 'live', dbPath: string, source: string) {
  const root = join(dirname(dbPath), 'ytdlp-cookies');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!lstatSync(root).isDirectory()) throw new Error('unsafe cookie directory');
  const dir = realpathSync(root);
  const path = join(dir, `${slot}.txt`);
  if (busy.has(path)) throw new Error('cookie jar in use');
  chmodSync(dir, 0o700);
  const seed = readSeed(source, dir);
  // Remember rotation even if the seed disappears before the other slot runs.
  // The live worker owns a separate lock. Neither process can see the other's busy set.
  const marker = join(dir, slot === 'live' ? 'live-seed.sha256' : 'seed.sha256');
  const previous = privateFile(marker)?.toString('utf8');
  const generation = seed ? createHash('sha256').update(seed).digest('hex') : previous;
  if (!generation) throw new Error('no cookie generation');
  if (generation !== previous) replace(marker, generation);
  const stamp = `${path}.sha256`;
  if (!currentJar(path, generation)) {
    let replacement: Buffer | undefined;
    for (const peer of slot === 'live' ? [] : slots) {
      if (peer === slot) continue;
      replacement = idleJar(join(dir, `${peer}.txt`), generation);
      if (replacement) break;
    }
    replacement ??= seed;
    if (!replacement) throw new Error('no usable cookies');
    replace(path, replacement);
    replace(stamp, fingerprint(generation, replacement));
  }
  return {
    path,
    save() {
      const updated = privateFile(path);
      if (updated && validJar(updated)) replace(stamp, fingerprint(generation, updated));
    },
  };
}

function cookieOperation<T>(operation: () => T) {
  try {
    return operation();
  } catch {
    // Filesystem errors contain paths. Never propagate them to logs or jobs.
    throw new Error('yt-dlp cookies unavailable');
  }
}

/** One instance per slot in the single worker. Hold the slot through child cleanup. */
export function createExecutor(slot: Slot | 'live', dbPath: string, source: string) {
  let tail = Promise.resolve();
  return function execute(run: (cookies?: string) => Promise<string>) {
    const result = tail.then(async () => {
      if (!source) return run();
      const cookies = cookieOperation(() => prepare(slot, dbPath, source));
      busy.add(cookies.path);
      try {
        const output = await run(cookies.path);
        cookieOperation(cookies.save);
        return output;
      } finally {
        busy.delete(cookies.path);
      }
    });
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  };
}

/** FIFO among runnable calls. A second call on a busy ID consumes no capacity. */
export function createRegistry(dbPath: string, source: string, proxy = false) {
  type Run = (
    cookies: string | undefined,
    onPartial: (classification: string) => void,
  ) => Promise<string>;
  const executors = new Map<Slot, ReturnType<typeof createExecutor>>();
  const running = new Set<Slot>();
  const waiting: { slot: Slot; start: () => void }[] = [];
  let limit = 2;
  let retryAt = 0;
  let delay = 0;
  let probing = false;
  let draining = false;
  let wake: unknown;

  function canStart() {
    return draining || (!probing && Date.now() >= retryAt);
  }

  function hasQueueCapacity() {
    return running.size - Number(running.has('discovery')) < limit;
  }

  function dispatch() {
    clearTimeout(wake);
    if (!draining && waiting.length && retryAt > Date.now()) {
      // A queued step must also progress without a worker poll (single-job run).
      wake = setTimeout(dispatch, retryAt - Date.now());
      return;
    }
    while (canStart()) {
      // Discovery has its own permit but participates in the same proxy cooldown.
      const index = waiting.findIndex(
        ({ slot }) => !running.has(slot) && (slot === 'discovery' || hasQueueCapacity()),
      );
      if (index < 0) return;
      const [next] = waiting.splice(index, 1);
      running.add(next.slot);
      next.start();
    }
  }

  function execute(slot: Slot, run: Run) {
    let executor = executors.get(slot);
    if (!executor) {
      executor = createExecutor(slot, dbPath, source);
      executors.set(slot, executor);
    }
    return new Promise<string>((resolve, reject) => {
      waiting.push({
        slot,
        async start() {
          const probe = retryAt > 0 && !draining;
          if (probe) probing = true;
          let tunnelFailed = false;
          let checked = false;
          try {
            const output = await executor((cookies) =>
              run(cookies, (classification) => {
                tunnelFailed = classification === 'proxy_connection_failed';
              }),
            );
            checked = true;
            resolve(output);
          } catch (error) {
            if (error instanceof Error) {
              tunnelFailed ||= error.message.endsWith(': proxy_connection_failed');
              // A remote rejection proves connectivity; a local launch error does not.
              checked =
                /: (video_unavailable|format_unavailable|authentication_required|rate_limited)$/.test(
                  error.message,
                );
            }
            reject(error);
          } finally {
            if (probe) probing = false;
            if (proxy && tunnelFailed && (!retryAt || probe)) {
              delay = delay ? Math.min(60000, delay * 2) : 5000;
              retryAt = Date.now() + delay;
            } else if (probe) {
              if (checked) delay = 0;
              retryAt = checked ? 0 : Date.now() + delay;
            }
            running.delete(slot);
            dispatch();
          }
        },
      });
      dispatch();
    });
  }
  return {
    execute,
    canDiscover: () => canStart() && !running.has('discovery'),
    canStart: () => canStart() && (!retryAt || hasQueueCapacity()),
    drain() {
      // The worker stops polling on shutdown. Finish already claimed steps.
      draining = true;
      dispatch();
    },
    setLimit(value: number) {
      limit = value;
      dispatch();
    },
  };
}
