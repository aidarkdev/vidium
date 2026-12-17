import { spawn } from 'node:child_process';

interface ProcessOptions {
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
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const { pid, stdout, stderr } = child;
  let stopping = false;
  let finished = false;
  let escalation: unknown;
  let afterEscalation: (() => void) | undefined;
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

  function stop() {
    if (finished || stopping) return;
    stopping = true;
    if (send('SIGTERM')) {
      escalation = setTimeout(() => {
        escalation = undefined;
        send('SIGKILL');
        afterEscalation?.();
      }, graceMs);
    }
  }

  function abort() {
    failure ??= Object.assign(new Error(`${binary} aborted`), { name: 'AbortError' });
    stop();
  }

  const completed = new Promise<Exit>((resolve, reject) => {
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
      function finish() {
        finished = true;
        signal?.removeEventListener('abort', abort);
        if (failure) reject(failure);
        else resolve({ code, signal: exitSignal });
      }
      // Helpers with independent stdio do not delay 'close'.
      if (grouped && escalation && send(0)) {
        afterEscalation = finish;
      } else {
        clearTimeout(escalation);
        finish();
      }
    });
  });
  return { pid, stdout, stderr, completed, stop };
}

interface RunOptions extends ProcessOptions {
  timeoutMs: number;
  maxStdoutBytes: number;
  tolerant?: boolean;
  hideStderr?: boolean;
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
    if (!options.hideStderr) tail = Buffer.concat([tail, chunk]).subarray(-stderrBytes);
  });
  try {
    const { code, signal } = await child.completed;
    if (failure) throw failure;
    if (signal) throw new Error(`${binary} terminated by ${signal}`);
    const output = Buffer.concat(chunks).toString('utf8').trim();
    if (code !== 0 && !(options.tolerant && output)) {
      const detail = tail.toString('utf8').trim();
      throw new Error(`${binary} exited with code ${code}${detail ? `: ${detail}` : ''}`);
    }
    return output;
  } finally {
    clearTimeout(timer);
  }
}
