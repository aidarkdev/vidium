// Stage 02 only. Run inside a loopback-only network policy, see docs/live/02-source.md.
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { startHttpSocksProxy } from '../src/infrastructure/http-socks-proxy.ts';
import { ffmpegArgs, select, startHlsGateway } from '../src/infrastructure/live-hls.js';

function newest(entries) {
  const active = entries.filter((entry) => entry.live_status === 'is_live');
  if (!active.length) throw new Error('no_live');
  if (active.length > 1 && active.some((entry) => !entry.release_timestamp)) {
    throw new Error('unknown_start_time');
  }
  return active.sort((a, b) => b.release_timestamp - a.release_timestamp)[0];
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
  if (/HTTP Error (403|429)/i.test(result.stderr)) throw new Error('source_refused');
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

async function remux(formats, proxy, { ca, onData } = {}) {
  let failure;
  const gateway = await startHlsGateway(
    formats,
    proxy,
    (error) => {
      failure = error;
      ffmpeg.kill('SIGKILL');
    },
    { ca, log: console.error },
  );
  const ffmpeg = spawn('ffmpeg', ffmpegArgs(gateway.urls, 90), {
    stdio: ['ignore', onData ? 'pipe' : 'inherit', 'pipe'],
    env: { PATH: '/usr/bin:/bin' },
  });
  if (onData) ffmpeg.stdout.on('data', onData);
  let tail = '';
  ffmpeg.stderr.on('data', (chunk) => {
    const text = tail + chunk.toString();
    tail = text.slice(-32);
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
      if (failure) reject(failure);
      else if (code === 0) resolve();
      else reject(new Error('remux_failed'));
    });
  }).finally(() => gateway.close());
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

export { newest, remux, select };
