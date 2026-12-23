// Local stages 01/02. For real media, pipe fragmented MP4 to stdin.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const seconds = Number(process.argv[2] ?? 120);
const height = Number(process.argv[3] ?? 0);
assert([0, 144, 240, 360, 480].includes(height));
assert(Number.isInteger(seconds) && seconds >= 10, 'Expected at least 10 seconds per mode');
const executablePath = [
  process.env.VIDIUM_CHROMIUM_PATH,
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
].find((path) => path && existsSync(path));
assert(executablePath, 'Set VIDIUM_CHROMIUM_PATH to a system browser');

const viewers = new Set();
const recent = [];
let init;
let sequence = 0;
const ready = Promise.withResolvers();

// Only the 32-bit top-level boxes produced by the fixed FFmpeg command below.
async function stream(stdout) {
  let pending = Buffer.alloc(0);
  let header;
  for await (const chunk of stdout) {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 8) {
      const size = pending.readUInt32BE();
      assert(size >= 8 && size <= 4 * 1024 * 1024);
      if (pending.length < size) break;
      const box = pending.subarray(0, size);
      pending = pending.subarray(size);
      const type = box.toString('ascii', 4, 8);
      const expected = init ? ['moof', 'mdat'] : ['ftyp', 'moov'];
      assert.equal(type, expected[header ? 1 : 0]);
      if (!header) {
        header = box;
        continue;
      }
      const pair = Buffer.concat([header, box]);
      header = undefined;
      if (!init) {
        init = pair;
        continue;
      }
      if (height) {
        // FFmpeg maps video first and writes version 1 tfdt at 90 kHz.
        const offset = pair.indexOf('tfdt');
        assert(offset > 0 && pair[offset + 4] === 1);
        console.log(
          'fragment',
          sequence + 1,
          Math.round(performance.now()),
          Number(pair.readBigUInt64BE(offset + 8)) / 90000,
        );
      }
      recent.push(pair);
      sequence++;
      if (recent.length > 5) recent.shift();
      if (recent.length === 5) ready.resolve();
      for (const res of viewers) {
        if (res.writableNeedDrain) res.destroy();
        else res.write(pair);
      }
    }
  }
  throw new Error('FFmpeg stopped');
}

const server = createServer((req, res) => {
  if (req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end('<button>Play</button><video playsinline></video>');
  }
  if (!['/1', '/5'].includes(req.url) || recent.length < 5) return res.writeHead(404).end();
  const count = Number(req.url.slice(1));
  console.log({ count, firstFragment: sequence - count + 1, sequence });
  res.writeHead(200, { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store' });
  res.write(init);
  for (const fragment of recent.slice(-count)) res.write(fragment);
  viewers.add(res);
  res.once('close', () => viewers.delete(res));
});

// Executed inside each isolated page. Detect rising edges of the two markers.
function instrument({ count, synthetic }) {
  const video = document.querySelector('video');
  const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const stats = { startupMs: null, waiting: 0, stalls: 0, errors: [], tones: 0, avMs: [] };
  video.addEventListener('waiting', () => {
    stats.waiting++;
    if (stats.startupMs !== null) stats.stalls++;
  });
  video.addEventListener('error', () => stats.errors.push(video.error.message));
  window.sample = () => ({
    ...stats,
    frames: video.webkitDecodedFrameCount,
    height: video.videoHeight,
    time: video.currentTime,
    muted: video.muted,
  });
  document.querySelector('button').addEventListener('click', async () => {
    const start = performance.now();
    const audio = new AudioContext();
    const analyser = audio.createAnalyser();
    analyser.fftSize = 1024;
    audio.createMediaElementSource(video).connect(analyser).connect(audio.destination);
    const samples = new Float32Array(analyser.fftSize);
    let bright = false;
    let loud = false;
    let flash;
    let tone;
    function measure() {
      const now = performance.now();
      if (synthetic) canvas.drawImage(video, 0, 0);
      const white = synthetic && canvas.getImageData(8, 8, 1, 1).data[0] > 180;
      analyser.getFloatTimeDomainData(samples);
      const sound = samples.some((value) => Math.abs(value) > 0.04);
      if (white && !bright) flash = now;
      if (sound && !loud) {
        tone = now;
        stats.tones++;
      }
      if (flash && tone) {
        stats.avMs.push(Math.round(tone - flash));
        flash = tone = undefined;
      }
      bright = white;
      loud = sound;
      requestAnimationFrame(measure);
    }
    video.src = `/${count}`;
    try {
      await Promise.all([audio.resume(), video.play()]);
      stats.startupMs = Math.round(performance.now() - start);
      measure();
    } catch (error) {
      stats.errors.push(String(error));
    }
  });
}

const sample = (page) => page.evaluate(() => window.sample());

async function join(browser, count) {
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.evaluate(instrument, { count, synthetic: !height });
  await page.click('button');
  await page.waitForFunction(
    () => window.sample().errors.length || window.sample().startupMs !== null,
    null,
    { timeout: 15000 },
  );
  const stats = await sample(page);
  console.log('joined', stats);
  assert.deepEqual(stats.errors, []);
  return page;
}

async function run(browser) {
  await ready.promise;
  const first = await join(browser, 5);
  await delay(12000, null, { ref: false });
  for (const count of height ? [5, 5] : [1, 5]) {
    const before = await sample(first);
    const second = await join(browser, count);
    const pages = [first, second];
    let previous = [before, await sample(second)];
    let maxGap = 0;
    for (let elapsed = 0; elapsed < seconds; elapsed += 5) {
      await delay(Math.min(5, seconds - elapsed) * 1000, null, { ref: false });
      const current = await Promise.all(pages.map(sample));
      maxGap = Math.max(maxGap, Math.abs(current[0].time - current[1].time));
      assert.equal(viewers.size, 2);
      for (const [i, stats] of current.entries()) {
        assert.deepEqual(stats.errors, []);
        assert.equal(stats.stalls, i === 0 ? before.stalls : 0, `Viewer ${i + 1} stalled`);
        assert.equal(stats.height, height || 360);
        assert(
          !stats.muted && stats.frames > previous[i].frames && stats.time > previous[i].time,
          JSON.stringify({ i, stats }),
        );
      }
      previous = current;
    }
    console.log({ maxGap });
    for (const [i, { avMs, ...stats }] of previous.entries()) {
      if (i === 0) avMs.splice(0, before.avMs.length);
      const sorted = avMs.map(Math.abs).sort((a, b) => a - b);
      const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1];
      console.log({ ...stats, pairs: sorted.length, p95, max: sorted.at(-1) });
      if (height) assert(stats.tones > (i === 0 ? before.tones : 0), 'No audio signal');
      else assert(sorted.length >= seconds * 0.8 && p95 <= 150, 'Check flash/tone sync');
    }
    await second.close();
    await delay(2000, null, { ref: false });
    assert.equal(viewers.size, 1);
    const after = await sample(first);
    assert(after.frames > previous[0].frames);
    assert.equal(after.stalls, before.stalls);
  }
}

const browser = await chromium.launch({
  executablePath,
  ignoreDefaultArgs: ['--mute-audio'],
  handleSIGINT: false,
  handleSIGTERM: false,
});
console.log(browser.version(), { seconds });
const ffmpeg = height
  ? null
  : spawn(
      'ffmpeg',
      [
        '-nostdin',
        '-loglevel',
        'error',
        '-re',
        '-f',
        'lavfi',
        '-i',
        "testsrc2=s=640x360:r=25,drawbox=w=32:h=32:c=white:t=fill:enable='lt(mod(n,25),5)',drawbox=w=32:h=32:c=black:t=fill:enable='gte(mod(n,25),5)'",
        '-f',
        'lavfi',
        '-i',
        "sine=f=880:r=48000,volume=0:enable='gte(mod(t,1),0.2)'",
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-tune',
        'zerolatency',
        '-g',
        '25',
        '-sc_threshold',
        '0',
        '-c:a',
        'aac',
        '-movflags',
        '+empty_moov+frag_keyframe+default_base_moof',
        '-f',
        'mp4',
        'pipe:1',
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
const stop = Promise.withResolvers();
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => stop.reject(new Error(signal)));
ffmpeg?.once('error', stop.reject);
try {
  server.listen(0, '127.0.0.1');
  await Promise.race([stream(ffmpeg?.stdout ?? process.stdin), run(browser), stop.promise]);
} finally {
  server.close();
  server.closeAllConnections();
  ffmpeg?.kill();
  if (height) process.stdin.destroy();
  await browser.close();
}
