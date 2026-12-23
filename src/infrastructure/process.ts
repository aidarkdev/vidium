import { spawn } from 'node:child_process';

interface ProcessOptions {
  env?: Record<string, string>;
  signal?: AbortSignal;
  graceMs?: number;
}

interface Exit {
  code: number | null;
  signal: string | null;
}

/** The caller owns both pipes and must consume them for the lifetime of the process. */
export function startProcess(binary: string, args: string[], options: ProcessOptions = {}) {
  const { signal, graceMs = 2000 } = options;
  signal?.throwIfAborted();
  // A separate process group lets us signal helpers without signalling the worker.
  const grouped = process.platform === 'linux';
  const child = spawn(binary, args, {
    detached: grouped,
    env: options.env,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const { pid, stdout, stderr } = child;
  let stopping = false;
  let finished = false;
  let escalation: unknown;
  let drainTimer: unknown;
  let closed: Exit | undefined;
  let finish: () => void;
  let failure: Error | undefined;

  function send(sig: string | 0): boolean {
    if (!pid) return false;
    try {
      if (grouped) return process.kill(-pid, sig);
      return sig !== 0 && child.kill(sig);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ESRCH') {
        failure ??= new Error(`Cannot signal ${binary}`);
      }
      return false;
    }
  }

  function limitDrain() {
    // A helper outside our process group may keep inherited pipes open indefinitely.
    drainTimer = setTimeout(() => {
      failure ??= new Error(`${binary} did not close its streams after stop`);
      stdout.destroy();
      stderr.destroy();
      finish();
    }, 500);
  }

  function stop() {
    if (finished || stopping) return;
    stopping = true;
    if (send('SIGTERM')) {
      escalation = setTimeout(() => {
        escalation = undefined;
        send('SIGKILL');
        if (closed) finish();
        else limitDrain();
      }, graceMs);
    } else {
      // The leader may have exited before the timeout fired.
      limitDrain();
    }
  }

  function abort() {
    failure ??= Object.assign(new Error(`${binary} aborted`), { name: 'AbortError' });
    stop();
  }

  const completed = new Promise<Exit>((resolve, reject) => {
    finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(escalation);
      clearTimeout(drainTimer);
      signal?.removeEventListener('abort', abort);
      if (failure) reject(failure);
      else if (closed) resolve(closed);
    };
    function fail(err: NodeJS.ErrnoException) {
      // Raw spawn errors include spawnargs, which may contain proxy credentials.
      failure ??= new Error(`${binary} process error: ${err.code ?? 'I/O failure'}`);
      stop();
    }
    child.on('error', fail);
    stdout.on('error', fail);
    stderr.on('error', fail);
    signal?.addEventListener('abort', abort, { once: true });
    child.on('exit', () => {
      // A surviving helper can hold a pipe open even after the leader exits.
      if (grouped && send(0)) stop();
    });
    child.on('close', (code, exitSignal) => {
      closed = { code, signal: exitSignal };
      // Helpers with independent stdio do not delay 'close'.
      if (grouped && escalation && send(0)) return;
      finish();
    });
  });
  return { pid, stdout, stderr, completed, stop };
}

interface RunOptions extends ProcessOptions {
  timeoutMs: number;
  maxStdoutBytes: number;
  tolerant?: boolean;
  onPartial?: (classification: string) => void;
  classifyStderr?: (tail: string) => string;
  warnStdoutBytes?: number;
}

const stderrBytes = 16 * 1024;

export async function runProcess(
  binary: string,
  args: string[],
  options: RunOptions,
): Promise<string> {
  const child = startProcess(binary, args, options);
  const chunks: Buffer[] = [];
  let size = 0;
  let tail = Buffer.from('');
  let failure: Error | undefined;
  function fail(reason: string) {
    failure ??= new Error(`${binary} ${reason}`);
    child.stop();
  }
  const timer = setTimeout(() => fail('timed out'), options.timeoutMs);
  child.stdout.on('data', (chunk) => {
    if (failure) return;
    size += chunk.length;
    if (size > options.maxStdoutBytes) fail(`stdout exceeded ${options.maxStdoutBytes} bytes`);
    else chunks.push(chunk);
  });
  child.stderr.on('data', (chunk) => {
    tail = Buffer.concat([tail, chunk]).subarray(-stderrBytes);
  });
  try {
    const { code, signal } = await child.completed;
    if (failure) throw failure;
    if (signal) throw new Error(`${binary} terminated by ${signal}`);
    if (options.warnStdoutBytes && size >= options.warnStdoutBytes) {
      console.warn(`${binary} large stdout: ${size} bytes (limit ${options.maxStdoutBytes})`);
    }
    const bytes = Buffer.concat(chunks);
    chunks.length = 0;
    const output = bytes.toString('utf8').trim();
    if (code !== 0) {
      const diagnostic = tail.toString('utf8').trim();
      const classification = options.classifyStderr?.(diagnostic);
      if (options.tolerant && output) {
        if (classification) options.onPartial?.(classification);
        return output;
      }
      const detail = classification ?? diagnostic;
      throw new Error(`${binary} exited with code ${code}${detail ? `: ${detail}` : ''}`);
    }
    return output;
  } catch (err) {
    throw failure ?? err;
  } finally {
    clearTimeout(timer);
  }
}
