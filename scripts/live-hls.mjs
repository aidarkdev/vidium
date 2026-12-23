import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Agent, get } from 'node:https';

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

export async function startHlsGateway(formats, proxy, fail, ca) {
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
  const server = createServer(async (req, res) => {
    const input = inputs.find((item) => req.url.startsWith(`${item.path}/`));
    const list = input && req.url === `${input.path}/live.m3u8`;
    const url = list ? input.url : (input?.segments.get(req.url) ?? input?.previous?.get(req.url));
    if (!url || req.method !== 'GET' || abort.signal.aborted) return res.writeHead(404).end();
    let reason = 'source_failed';
    try {
      const request = get(url, {
        agent,
        headers: { ...input.headers, Range: 'bytes=0-' },
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(20000)]),
      });
      const [response] = await once(request, 'response');
      request.on('error', () => response.destroy());
      const status = response.statusCode;
      if (status === 403 || status === 429) reason = 'source_refused';
      if (status !== 200 && status !== 206) throw new Error();
      const chunks = [];
      let size = 0;
      for await (const chunk of response) {
        size += chunk.length;
        if (size > 6 * 1024 ** 2) throw new Error();
        chunks.push(chunk);
      }
      const data = Buffer.concat(chunks);
      if (!list && (data[0] !== 0x47 || data[188] !== 0x47)) throw new Error();
      const body = list ? rewrite(data.toString().replaceAll('\r\n', '\n'), input) : data;
      console.error(list ? 'playlist' : 'segment', status, size);
      res.writeHead(200, {
        'Content-Type': list ? 'application/vnd.apple.mpegurl' : 'video/mp2t',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
    } catch (error) {
      if (!abort.signal.aborted) {
        abort.abort();
        if (/CERT|SELF_SIGNED|ISSUER/.test(error.code)) reason = 'tls_failed';
        fail(new Error(reason));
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
