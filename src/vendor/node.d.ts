/**
 * node.d.ts — minimal type declarations for Node.js built-ins used in this project.
 * Vendored to avoid @types/node dependency.
 */

// ── Globals ───────────────────────────────────────────────────────────────────

interface FetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

declare function fetch(url: string, init?: Record<string, unknown>): Promise<FetchResponse>;

declare class AbortController {
  signal: AbortSignal;
  abort(reason?: unknown): void;
}

declare class AbortSignal {
  static any(signals: AbortSignal[]): AbortSignal;
  readonly aborted: boolean;
  readonly reason: unknown;
  static timeout(ms: number): AbortSignal;
  throwIfAborted(): void;
  addEventListener(event: 'abort', listener: () => void, options: { once: boolean }): void;
  removeEventListener(event: 'abort', listener: () => void): void;
}

declare const console: {
  log(...args: unknown[]): void;
  error(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  info(...args: unknown[]): void;
  debug(...args: unknown[]): void;
};

declare function setTimeout(handler: () => void, timeout?: number): unknown;
declare function clearTimeout(id: unknown): void;
declare function setInterval(handler: () => void, timeout?: number): unknown;
declare function clearInterval(id: unknown): void;

declare module 'node:timers/promises' {
  const timers: {
    setTimeout(ms: number, value: undefined, options: { signal: AbortSignal }): Promise<void>;
  };
  export default timers;
}

declare const process: {
  pid: number;
  stdin: NodeJS.ReadableStream;
  exitCode: number;
  env: Record<string, string | undefined>;
  argv: string[];
  execPath: string;
  platform: string;
  kill(pid: number, signal: string | 0): boolean;
  cwd(): string;
  on(event: 'SIGTERM' | 'SIGINT', listener: () => void): void;
  exit(code?: number): never;
};

declare class Buffer {
  readonly [index: number]: number;
  static concat(buffers: Buffer[]): Buffer;
  static from(data: number[]): Buffer;
  static from(data: string, encoding?: string): Buffer;
  static from(data: Buffer | ArrayBuffer): Buffer;
  static alloc(size: number): Buffer;
  copy(target: Buffer, targetStart: number, sourceStart: number, sourceEnd: number): number;
  readUInt32BE(offset?: number): number;
  readBigUInt64BE(offset?: number): bigint;
  subarray(start: number, end?: number): Buffer;
  toString(encoding?: string, start?: number, end?: number): string;
  length: number;
}

declare namespace NodeJS {
  interface ErrnoException extends Error {
    code?: string;
  }

  interface ReadableStream {
    destroy(): this;
    on(event: 'data', listener: (chunk: Buffer) => void): this;
    on(event: 'error', listener: (error: Error) => void): this;
  }
}

interface ImportMeta {
  url: string;
  dirname: string;
  main: boolean;
}

// ── node:module ───────────────────────────────────────────────────────────────

declare module 'node:readline' {
  export function createInterface(options: { input: NodeJS.ReadableStream }): {
    on(event: 'line', listener: (line: string) => void): void;
    close(): void;
  };
}

declare module 'node:module' {
  // biome-ignore lint/suspicious/noExplicitAny: dynamic require returns unknown types
  function createRequire(url: string): (id: string) => any;
  export { createRequire };
}

// ── node:sqlite ───────────────────────────────────────────────────────────────

declare module 'node:sqlite' {
  export interface StatementResultingChanges {
    changes: number;
    lastInsertRowid: number | bigint;
  }

  export interface StatementSync {
    all(...params: unknown[]): Record<string, unknown>[];
    get(...params: unknown[]): Record<string, unknown> | undefined;
    run(...params: unknown[]): StatementResultingChanges;
    iterate(...params: unknown[]): Iterator<Record<string, unknown>>;
    setReadBigInts(enabled: boolean): void;
    expandedSQL: string;
    sourceSQL: string;
  }

  export interface DatabaseSyncOptions {
    open?: boolean;
    readOnly?: boolean;
    enableForeignKeyConstraints?: boolean;
    enableDoubleQuotedStringLiterals?: boolean;
  }

  export class DatabaseSync {
    constructor(location: string, options?: DatabaseSyncOptions);
    open(): void;
    close(): void;
    exec(sql: string): void;
    prepare(sql: string): StatementSync;
    function(name: string, fn: (...args: unknown[]) => unknown): void;
    loadExtension(path: string, entryPoint?: string): void;
    isOpen: boolean;
    isInTransaction: boolean;
  }
}

// ── node:child_process ────────────────────────────────────────────────────────

declare module 'node:child_process' {
  interface ChildProcess {
    pid?: number;
    kill(signal: string): boolean;
    stdout: NodeJS.ReadableStream;
    stderr: NodeJS.ReadableStream;
    on(
      event: 'close' | 'exit',
      listener: (code: number | null, signal: string | null) => void,
    ): this;
    on(event: 'error', listener: (err: Error) => void): this;
  }

  function spawn(
    command: string,
    args?: string[],
    options?: {
      env?: Record<string, string>;
      detached: boolean;
      shell: false;
      stdio: ['ignore', 'pipe', 'pipe'];
    },
  ): ChildProcess;

  export { spawn, ChildProcess };
}

// ── node:crypto ───────────────────────────────────────────────────────────────

declare module 'node:crypto' {
  interface Hash {
    update(data: string | Buffer): Hash;
    digest(encoding: 'hex'): string;
  }

  function createHash(algorithm: string): Hash;
  function randomBytes(size: number): Buffer;
  function timingSafeEqual(a: Buffer, b: Buffer): boolean;
  function scrypt(
    password: string,
    salt: Buffer,
    keylen: number,
    callback: (err: Error | null, derivedKey: Buffer) => void,
  ): void;

  export { createHash, randomBytes, timingSafeEqual, scrypt };
}

// ── node:fs ───────────────────────────────────────────────────────────────────

declare module 'node:fs' {
  interface FileStats {
    nlink: number;
    size: number;
    mtimeMs: number;
    isFile(): boolean;
    isDirectory(): boolean;
  }
  export const constants: { O_RDONLY: number; O_NOFOLLOW: number; O_NONBLOCK: number };
  export function openSync(path: string, flags: number): number;
  export function closeSync(fd: number): void;
  export function fstatSync(fd: number): FileStats;
  export function lstatSync(path: string): FileStats;
  export function lstatSync(
    path: string,
    options: { throwIfNoEntry: false },
  ): FileStats | undefined;
  function existsSync(path: string): boolean;
  function mkdirSync(path: string, options?: { recursive?: boolean; mode?: number }): void;
  export function chmodSync(path: string, mode: number): void;
  export function realpathSync(path: string): string;
  function unlinkSync(path: string): void;
  function statfsSync(path: string): {
    bsize: number;
    blocks: number;
    bfree: number;
    bavail: number;
  };
  function statSync(path: string): {
    size: number;
    atimeMs: number;
    mtimeMs: number;
    isFile(): boolean;
  };
  function writeFileSync(
    path: string,
    data: string | Buffer,
    options?: { mode: number; flag: string },
  ): void;
  function readdirSync(path: string): string[];
  function renameSync(oldPath: string, newPath: string): void;
  function createWriteStream(path: string): NodeJS.ReadableStream;
  function readFileSync(path: string, encoding: 'utf8'): string;
  function readFileSync(path: string): Buffer;

  export {
    existsSync,
    mkdirSync,
    unlinkSync,
    statfsSync,
    statSync,
    writeFileSync,
    readdirSync,
    renameSync,
    createWriteStream,
    readFileSync,
  };
}

// ── node:fs/promises ──────────────────────────────────────────────────────────

declare module 'node:fs/promises' {
  function writeFile(path: string, data: string | Buffer | Uint8Array): Promise<void>;
  function readFile(path: string, encoding: 'utf8'): Promise<string>;
  function readFile(path: string): Promise<Buffer>;
  function unlink(path: string): Promise<void>;
  function stat(
    path: string,
  ): Promise<{ size: number; mode: number; atimeMs: number; isFile(): boolean }>;
  function chmod(path: string, mode: number): Promise<void>;
  function readdir(path: string): Promise<string[]>;
  function readdir(
    path: string,
    options: { withFileTypes: true },
  ): Promise<Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>>;
  function mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;
  function rename(oldPath: string, newPath: string): Promise<void>;
  function rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;

  export { writeFile, readFile, unlink, stat, chmod, readdir, mkdir, rename, rm };
}

// ── node:http ─────────────────────────────────────────────────────────────────

declare module 'node:http' {
  import type { Socket } from 'node:net';
  interface IncomingMessage {
    resume(): this;
    statusCode?: number;
    pipe(destination: ServerResponse): void;
    readonly destroyed: boolean;
    method?: string;
    url?: string;
    headers: Record<string, string | string[] | undefined>;
    socket: Socket & { remoteAddress?: string };
    destroy(err?: Error): void;
    on(event: 'data', listener: (chunk: Buffer) => void): this;
    on(event: 'end', listener: () => void): this;
    on(event: 'error', listener: (err: Error) => void): this;
  }

  interface ServerResponse {
    readonly writableLength: number;
    once(event: 'close' | 'error', listener: () => void): this;
    destroy(): this;
    readonly destroyed: boolean;
    headersSent: boolean;
    statusCode: number;
    setHeader(name: string, value: string | number): void;
    getHeader(name: string): string | number | string[] | undefined;
    writeHead(statusCode: number, headers?: Record<string, string | number>): void;
    write(chunk: string | Buffer): void;
    end(chunk?: string | Buffer): void;
  }

  interface Server {
    address(): { port: number } | null;
    on(event: 'connection', listener: (socket: Socket) => void): this;
    on(
      event: 'connect',
      listener: (req: IncomingMessage, socket: Socket, head: Buffer) => void,
    ): this;
    once(event: 'error', listener: (error: Error) => void): this;
    listen(port: number, host: string, callback?: () => void): void;
    listen(options: { fd: number } | { path: string }, callback?: () => void): void;
    closeAllConnections(): void;
    close(callback?: () => void): void;
  }

  export function request(
    options: Record<string, unknown>,
    callback: (response: IncomingMessage) => void,
  ): { on(event: 'error', listener: () => void): void; end(): void };

  function createServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Server;

  export { createServer, IncomingMessage, ServerResponse, Server };
}

// ── node:net ──────────────────────────────────────────────────────────────────

declare module 'node:net' {
  export interface Socket {
    destroyed: boolean;
    readableEnded: boolean;
    destroy(error?: Error): void;
    write(data: string | Buffer): boolean;
    end(data?: string): void;
    pipe(destination: Socket): Socket;
    read(size: number): Buffer | null;
    on(event: 'error' | 'close' | 'end', listener: () => void): this;
  }
  export function connect(port: number, host: string): Socket;
  function isIP(input: string): 0 | 4 | 6;

  export { isIP };
}

declare module 'node:events' {
  export function once(socket: import('node:net').Socket, event: 'readable'): Promise<unknown>;
}

declare module 'node:url' {
  export class URL {
    constructor(input: string);
    protocol: string;
    username: string;
    password: string;
    hostname: string;
    port: string;
    pathname: string;
    search: string;
    hash: string;
  }
}

// ── node:path ─────────────────────────────────────────────────────────────────

declare module 'node:path' {
  function join(...paths: string[]): string;
  function basename(path: string, ext?: string): string;
  function extname(path: string): string;
  function dirname(path: string): string;
  function relative(from: string, to: string): string;
  function resolve(...paths: string[]): string;

  export { join, basename, extname, dirname, relative, resolve };
}

// ── node:stream ───────────────────────────────────────────────────────────────

declare module 'node:stream' {
  interface Readable {
    pipe<T extends Writable>(destination: T): T;
    on(event: 'data', listener: (chunk: Buffer) => void): this;
    on(event: 'end', listener: () => void): this;
    on(event: 'error', listener: (err: Error) => void): this;
  }

  interface Writable {
    write(chunk: string | Buffer): boolean;
    end(chunk?: string | Buffer): void;
    on(event: 'finish', listener: () => void): this;
    on(event: 'error', listener: (err: Error) => void): this;
  }

  export { Readable, Writable };
}
