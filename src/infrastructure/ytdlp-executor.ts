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

type Slot = 'catalog' | 'media-1';

// Bound synchronous reads on the worker's event loop, even for a misconfigured path.
const maxCookieBytes = 8 * 1024 ** 2;

function fingerprint(seed: Buffer, jar: Buffer) {
  return createHash('sha256').update(`${seed.length}:`).update(seed).update(jar).digest('hex');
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

function prepare(slot: Slot, dbPath: string, source: string) {
  const dir = join(dirname(dbPath), 'ytdlp-cookies');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory() || dirname(realpathSync(source)) === realpathSync(dir)) {
    throw new Error('unsafe cookie directory');
  }
  chmodSync(dir, 0o700);
  const stat = lstatSync(source);
  if (!stat.isFile() || stat.size > maxCookieBytes) throw new Error('invalid cookie source');
  const seed = readFileSync(source);
  if (!seed.length) throw new Error('empty cookie source');
  const path = join(dir, `${slot}.txt`);
  const stamp = `${path}.sha256`;
  const jar = privateFile(path);
  // A changed seed or interrupted yt-dlp write invalidates just this slot.
  if (!jar?.length || privateFile(stamp)?.toString('utf8') !== fingerprint(seed, jar)) {
    replace(path, seed);
  }
  return {
    path,
    save() {
      const updated = privateFile(path);
      if (updated?.length) replace(stamp, fingerprint(seed, updated));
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
export function createExecutor(slot: Slot, dbPath: string, source: string) {
  let tail = Promise.resolve();
  return function execute(run: (cookies?: string) => Promise<string>) {
    const result = tail.then(async () => {
      if (!source) return run();
      const cookies = cookieOperation(() => prepare(slot, dbPath, source));
      const output = await run(cookies.path);
      cookieOperation(cookies.save);
      return output;
    });
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  };
}
