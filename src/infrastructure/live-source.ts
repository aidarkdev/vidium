import { config } from '../config.ts';
import { startHttpSocksProxy } from './http-socks-proxy.ts';
import { expired, ffmpegArgs, select, startHlsGateway } from './live-hls.js';
import { startProcess } from './process.ts';
import { resolveLiveStream } from './ytdlp.ts';

export async function resolveSource(url: string, limit: number, signal: AbortSignal, id?: string) {
  if (!/^socks5h?:\/\/127\.0\.0\.1:\d+\/?$/.test(config.YTDLP_PROXY)) {
    throw new Error('expected_local_socks');
  }
  const stream = await resolveLiveStream(url, signal, id);
  if (!stream) return null;
  const formats = select(stream.formats ?? [], limit);
  return { id: stream.id, title: stream.title, height: formats[0].height as number, formats };
}

export async function remuxSource(
  source: NonNullable<Awaited<ReturnType<typeof resolveSource>>>,
  signal: AbortSignal,
  push: (chunk: Buffer) => void,
) {
  if (source.formats.some((format: { url: string }) => expired(format.url)))
    throw new Error('url_expired');
  const proxy = await startHttpSocksProxy(config.YTDLP_PROXY);
  let gateway: Awaited<ReturnType<typeof startHlsGateway>> | undefined;
  try {
    signal.throwIfAborted();
    const failure = new AbortController();
    gateway = await startHlsGateway(
      source.formats,
      proxy.url,
      (error: Error) => failure.abort(error),
      { signal },
    );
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
    const result = await child.completed.catch((error) => {
      if (
        proxy.tunnelFailed &&
        failure.signal.reason instanceof Error &&
        failure.signal.reason.message === 'source_failed'
      )
        throw new Error('proxy_connection_failed');
      throw failure.signal.reason ?? error;
    });
    if (result.code !== 0) throw new Error('remux_failed');
  } finally {
    gateway?.close();
    await proxy.close();
  }
}
