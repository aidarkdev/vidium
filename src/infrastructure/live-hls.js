import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Agent, get } from 'node:https';
import { setTimeout as wait } from 'node:timers/promises';

export function select(formats, limit, split = false) {
  const inputs = formats.filter(
    (f) => ['m3u8', 'm3u8_native'].includes(f.protocol) && f.url?.startsWith('https://'),
  );
  const audio = inputs.findLast((f) => f.vcodec === 'none' && /^mp4a\.40\./.test(f.acodec));
  const choices = inputs.filter(
    (f) =>
      Number.isInteger(f.height) &&
      f.height > 0 &&
      f.height <= limit &&
      /^avc1\./.test(f.vcodec) &&
      ((!split && /^mp4a\.40\./.test(f.acodec)) || (audio && f.acodec === 'none')),
  );
  const video = choices.sort((a, b) => b.height - a.height)[0];
  if (!video) throw new Error('no_compatible_format');
  return video.acodec === 'none' ? [video, audio] : [video];
}

// Only the stage 02 probe limits the duration of the stream.
export function ffmpegArgs(urls, duration) {
  return [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'warning',
    ...urls.flatMap((url) => [
      '-protocol_whitelist',
      'http,tcp',
      '-rw_timeout',
      '25000000',
      '-f',
      'hls',
      '-i',
      url,
    ]),
    '-map',
    '0:v:0',
    '-map',
    `${urls.length - 1}:a:0`,
    '-c',
    'copy',
    ...(duration ? ['-t', String(duration)] : []),
    '-bsf:a',
    'aac_adtstoasc',
    '-video_track_timescale',
    '90000',
    '-movflags',
    '+delay_moov+frag_keyframe+default_base_moof+skip_trailer',
    '-f',
    'mp4',
    'pipe:1',
  ];
}

function mediaURL(value, base) {
  const url = new URL(value, base);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error();
  if (
    base &&
    url.origin !== base.origin &&
    (url.port || !url.hostname.endsWith('.googlevideo.com'))
  )
    throw new Error();
  return url;
}

// Only plain MPEG-TS media playlists. Never pass upstream URI-bearing tags to FFmpeg.
function rewrite(text, input) {
  if (!text.startsWith('#EXTM3U\n')) throw new Error();
  const next = new Map();
  const lines = text.split('\n').map((line) => {
    if (!line || line === '#EXTM3U') return line;
    if (line.startsWith('#')) {
      if (/^#EXT-X-(KEY|MAP|BYTERANGE|STREAM-INF|PART|SKIP)|URI\s*=/i.test(line)) throw new Error();
      if (/^#EXTINF:\d+(\.\d+)?,/.test(line)) return `${line.split(',')[0]},`;
      if (/^#EXT-X-((VERSION|TARGETDURATION|MEDIA-SEQUENCE):\d+|DISCONTINUITY|ENDLIST)$/.test(line))
        return line;
      return '';
    }
    const path = `${input.path}/${randomUUID()}.ts`;
    next.set(path, mediaURL(line, input.url));
    return path;
  });
  if (!next.size) throw new Error();
  input.previous = input.segments;
  input.segments = next;
  return lines.join('\n');
}

export function expired(url) {
  const match = /[/?&]expire[=/](\d+)/.exec(url);
  return !!match && Number(match[1]) * 1000 <= Date.now();
}

// A partial body never reaches FFmpeg. Retry only this GET, within one shared budget.
async function download(url, options, signal) {
  const deadline = Date.now() + 20_000;
  for (const delay of [0, 250, 750]) {
    if (deadline - Date.now() <= delay) break;
    if (delay) await wait(delay, undefined, { signal });
    signal.throwIfAborted();
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const timeout = AbortSignal.timeout(Math.min(12_000, remaining));
    try {
      const request = get(url, { ...options, signal: AbortSignal.any([signal, timeout]) });
      const [response] = await once(request, 'response');
      request.on('error', () => response.destroy());
      const status = response.statusCode;
      if (status !== 200 && status !== 206) {
        response.destroy();
        const after = response.headers['retry-after'];
        if ((status === 429 || status === 503) && after) {
          const until = /^\d+$/.test(after) ? Date.now() + Number(after) * 1000 : Date.parse(after);
          if (until > Date.now()) throw Object.assign(new Error('source_refused'), { until });
        }
        if ([500, 502, 503, 504].includes(status)) continue;
        if (status === 410 || (status === 403 && expired(url.href))) throw new Error('url_expired');
        if (status === 403 || status === 429) throw new Error('source_refused');
        throw new Error('source_failed');
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of response) {
        size += chunk.length;
        if (size > 6 * 1024 ** 2) throw new Error('source_failed');
        chunks.push(chunk);
      }
      return { status, data: Buffer.concat(chunks) };
    } catch (error) {
      if (
        timeout.aborted ||
        ['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'ERR_STREAM_PREMATURE_CLOSE'].includes(
          error.code,
        )
      )
        continue;
      throw error;
    }
  }
  throw new Error('source_failed');
}

export async function startHlsGateway(formats, proxy, fail, { ca, log, signal } = {}) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(proxy)) throw new Error('invalid_proxy');
  const agent = new Agent({
    proxyEnv: { HTTPS_PROXY: proxy },
    rejectUnauthorized: true,
    ca,
    keepAlive: true,
    maxSockets: 4,
  });
  const inputs = formats.map((format) => ({
    url: mediaURL(format.url),
    path: `/${randomUUID()}`,
    segments: new Map(),
    headers: Object.fromEntries(
      Object.entries(format.http_headers ?? {}).filter(([name]) =>
        /^(user-agent|accept|accept-language|referer|origin)$/i.test(name),
      ),
    ),
  }));
  const abort = new AbortController();
  const stopped = signal ? AbortSignal.any([signal, abort.signal]) : abort.signal;
  const server = createServer(async (req, res) => {
    const input = inputs.find((item) => req.url.startsWith(`${item.path}/`));
    const list = input && req.url === `${input.path}/live.m3u8`;
    const url = list ? input.url : (input?.segments.get(req.url) ?? input?.previous?.get(req.url));
    if (!url || req.method !== 'GET' || stopped.aborted) return res.writeHead(404).end();
    try {
      const headers = { ...input.headers, Range: 'bytes=0-' };
      const { status, data } = await download(url, { agent, headers }, stopped);
      if (!list && (data[0] !== 0x47 || data[188] !== 0x47)) throw new Error();
      const body = list ? rewrite(data.toString().replaceAll('\r\n', '\n'), input) : data;
      log?.(list ? 'playlist' : 'segment', status, data.length);
      res.writeHead(200, {
        'Content-Type': list ? 'application/vnd.apple.mpegurl' : 'video/mp2t',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
    } catch (error) {
      if (!stopped.aborted) {
        abort.abort();
        if (['source_refused', 'url_expired'].includes(error.message)) fail(error);
        else
          fail(
            new Error(/CERT|SELF_SIGNED|ISSUER/.test(error.code) ? 'tls_failed' : 'source_failed'),
          );
      }
      res.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    urls: inputs.map(({ path }) => `http://127.0.0.1:${server.address().port}${path}/live.m3u8`),
    close() {
      abort.abort();
      agent.destroy();
      server.close();
      server.closeAllConnections();
    },
  };
}
