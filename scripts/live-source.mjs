// Stage 02 only. Run inside a loopback-only network policy, see docs/live/02-source.md.
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { startHttpSocksProxy } from '../src/infrastructure/http-socks-proxy.ts';

function newest(entries) {
  const active = entries.filter((entry) => entry.live_status === 'is_live');
  if (!active.length) throw new Error('no_live');
  if (active.length > 1 && active.some((entry) => !entry.release_timestamp)) {
    throw new Error('unknown_start_time');
  }
  return active.sort((a, b) => b.release_timestamp - a.release_timestamp)[0];
}

function select(formats, limit, split = false) {
  const inputs = formats.filter(
    (f) => ['https', 'm3u8', 'm3u8_native'].includes(f.protocol) && f.url?.startsWith('https://'),
  );
  const audio = inputs.findLast((f) => f.vcodec === 'none' && /^mp4a\.40\./.test(f.acodec));
  const choices = inputs.filter(
    (f) =>
      f.height > 0 &&
      f.height <= limit &&
      /^avc1\./.test(f.vcodec) &&
      ((!split && /^mp4a\.40\./.test(f.acodec)) || (audio && f.acodec === 'none')),
  );
  const video = choices.sort((a, b) => b.height - a.height)[0];
  if (!video) throw new Error('no_compatible_format');
  return video.acodec === 'none' ? [video, audio] : [video];
}

function inspect(proxy, url, extra = []) {
  const result = spawnSync(
    '/usr/local/bin/yt-dlp',
    [
      '--ignore-config',
      '--no-cache-dir',
      '--proxy',
      proxy,
      '--js-runtimes',
      `node:${process.execPath}`,
      '--socket-timeout',
      '10',
      '--retries',
      '0',
      '--extractor-retries',
      '0',
      '--ignore-no-formats-error',
      '-J',
      ...extra,
      '--',
      url,
    ],
    { env: { PATH: '/usr/bin:/bin' }, maxBuffer: 16 * 1024 ** 2, timeout: 60000 },
  );
  if (result.status !== 0) throw new Error('metadata_failed');
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error('invalid_metadata');
  }
}

function resolveChannel(proxy, channel) {
  if (!/^@[\w.-]+$/.test(channel)) throw new Error('expected_channel_handle');
  const { entries } = inspect(proxy, `https://www.youtube.com/${channel}/streams`, [
    '--flat-playlist',
    '--playlist-end',
    '20',
  ]);
  const statuses = entries.map((entry) => entry.live_status);
  console.error({ statuses });
  const active = entries.filter((entry) => entry.live_status === 'is_live');
  return newest(
    active.map(({ id }) => {
      if (!/^[\w-]{11}$/.test(id)) throw new Error('invalid_id');
      return inspect(proxy, `https://www.youtube.com/watch?v=${id}`);
    }),
  );
}

function inputArgs(format, proxy) {
  const headers = Object.entries(format.http_headers ?? {})
    .filter(
      ([name, value]) =>
        /^(user-agent|accept|accept-language|referer|origin)$/i.test(name) && !/[\r\n]/.test(value),
    )
    .map(([name, value]) => `${name}: ${value}\r\n`)
    .join('');
  const url = new URL(format.url);
  const expires = url.searchParams.get('expire') || url.pathname.match(/\/expire\/(\d+)/)?.[1];
  if (format.protocol)
    console.error({
      height: format.height,
      protocol: format.protocol,
      video: format.vcodec,
      audio: format.acodec,
      ttlSeconds: expires ? Math.round(Number(expires) - Date.now() / 1000) : null,
      headers: headers
        .split('\r\n')
        .filter(Boolean)
        .map((line) => line.split(':')[0]),
    });
  return [
    '-protocol_whitelist',
    'https,http,tls,tcp,httpproxy,crypto',
    ...(url.protocol === 'https:' ? ['-tls_verify', '1'] : []),
    '-http_proxy',
    proxy,
    '-rw_timeout',
    '15000000',
    ...(headers ? ['-headers', headers] : []),
    '-i',
    format.url,
  ];
}

function ffmpegArgs(formats, proxy) {
  return [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'warning',
    ...formats.flatMap((format) => inputArgs(format, proxy)),
    '-map',
    '0:v:0',
    '-map',
    `${formats.length - 1}:a:0`,
    '-c',
    'copy',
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

async function remux(formats, proxy) {
  const ffmpeg = spawn('ffmpeg', ffmpegArgs(formats, proxy), {
    stdio: ['ignore', 'inherit', 'pipe'],
    env: { PATH: '/usr/bin:/bin', http_proxy: proxy, https_proxy: proxy },
  });
  let tail = '';
  let refused = false;
  ffmpeg.stderr.on('data', (chunk) => {
    const text = tail + chunk.toString();
    tail = text.slice(-32);
    if (refused) return;
    if (/HTTP error (403|429)|403 Forbidden|429 Too Many Requests/i.test(text)) {
      refused = true;
      ffmpeg.kill('SIGKILL');
      return;
    }
    const reason = text.match(
      /HTTP error \d+|Connection refused|Invalid data|not on whitelist|certificate verification failed|timed out|Malformed AAC|Broken pipe|failed to reload playlist|failed to open segment/i,
    );
    if (reason) console.error(reason[0]);
  });
  const monitor = setInterval(() => {
    if (ffmpeg.exitCode !== null) return;
    try {
      const rss = readFileSync(`/proc/${ffmpeg.pid}/status`, 'utf8').match(/VmRSS:\s+(\d+)/);
      console.error({
        nodeKiB: Math.round(process.memoryUsage().rss / 1024),
        ffmpegKiB: Number(rss?.[1]),
      });
    } catch {
      clearInterval(monitor);
    }
  }, 15000).unref();
  await new Promise((resolve, reject) => {
    ffmpeg.once('error', reject);
    ffmpeg.once('close', (code) => {
      clearInterval(monitor);
      if (refused) reject(new Error('source_refused'));
      else if (code === 0) resolve();
      else reject(new Error('remux_failed'));
    });
  });
}

async function main() {
  const [channel, quality, mode] = process.argv.slice(2);
  const socks = process.env.YTDLP_PROXY;
  if (!process.env.INVOCATION_ID || process.env.LIVE_LOOPBACK_ONLY !== '1') {
    throw new Error('Run in a verified loopback-only systemd unit (docs/live/02-source.md)');
  }
  if (![360, 480].includes(Number(quality))) throw new Error('expected_360_or_480');
  if (!/^socks5h?:\/\/127\.0\.0\.1:\d+\/?$/.test(socks)) throw new Error('expected_local_socks');
  const proxy = await startHttpSocksProxy(socks);
  try {
    const entry = resolveChannel(socks, channel);
    const inputs = select(entry.formats ?? [], Number(quality), mode === 'split');
    await remux(inputs, proxy.url);
  } finally {
    await proxy.close();
  }
}

if (import.meta.main) await main();

export { ffmpegArgs, newest, select };
