import { config } from '../config.ts';
import { startHttpSocksProxy } from './http-socks-proxy.ts';
import { ffmpegArgs, select, startHlsGateway } from './live-hls.js';
import { startProcess } from './process.ts';
import { resolveLiveStream } from './ytdlp.ts';

export async function resolveSource(url: string, limit: number, signal: AbortSignal) {
  if (!/^socks5h?:\/\/127\.0\.0\.1:\d+\/?$/.test(config.YTDLP_PROXY)) {
    throw new Error('expected_local_socks');
  }
  const stream = await resolveLiveStream(url, signal);
  const formats = select(stream.formats ?? [], limit);
  return { title: stream.title, height: formats[0].height as number, formats };
}

export async function remuxSource(
  source: Awaited<ReturnType<typeof resolveSource>>,
  signal: AbortSignal,
  push: (chunk: Buffer) => void,
) {
  const proxy = await startHttpSocksProxy(config.YTDLP_PROXY);
  let gateway: Awaited<ReturnType<typeof startHlsGateway>> | undefined;
  try {
    signal.throwIfAborted();
    const failure = new AbortController();
    gateway = await startHlsGateway(source.formats, proxy.url, () => failure.abort());
    const child = startProcess('ffmpeg', ffmpegArgs(gateway.urls), {
      // The gateway owns proxying. Keep credentials and ambient HTTP proxies out of FFmpeg.
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      signal: AbortSignal.any([signal, failure.signal]),
    });
    child.stderr.on('data', () => {});
    child.stdout.on('data', (chunk) => {
      if (signal.aborted || failure.signal.aborted) return;
      try {
        push(chunk);
      } catch {
        failure.abort();
      }
    });
    const result = await child.completed;
    if (result.code !== 0) throw new Error('remux_failed');
  } finally {
    gateway?.close();
    await proxy.close();
  }
}
