import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { acquireWorkerLock } from '../../src/queue/worker-lock.ts';
import { createHttpHarness } from './http-test-helpers.mjs';
import { fragment } from './live-fragment.mjs';

const video = execFileSync('ffmpeg', [
  '-v',
  'error',
  '-f',
  'lavfi',
  '-i',
  'color=s=160x90:r=25',
  '-f',
  'lavfi',
  '-i',
  'sine=r=48000',
  '-t',
  '2',
  '-c:v',
  'libx264',
  '-g',
  '25',
  '-c:a',
  'aac',
  '-video_track_timescale',
  '90000',
  '-movflags',
  '+delay_moov+frag_keyframe+default_base_moof+skip_trailer',
  '-f',
  'mp4',
  'pipe:1',
]);
const h = await createHttpHarness('restream', {
  YTDLP_PROXY: 'socks5h://127.0.0.1:1',
  PROXY_STATUS_PATH: '/unused',
});
const { db } = h;
const { createLiveWorker } = await import('../../src/live-worker.ts');
const { setChannelLiveEnabled, recordLiveActivity, saveLiveHeight } = await import(
  '../../src/catalog/live.ts'
);
const state = () => db.prepare('SELECT * FROM live_state').get();
const [a, b, c] = ['one', 'two', 'three'].map((name) => {
  const { id } = h.seedChannel({ name });
  setChannelLiveEnabled(id, true);
  return id;
});
test.after(h.close);

function viewer() {
  return Object.assign(new EventEmitter(), {
    writableLength: 0,
    writeHead() {},
    write() {},
    destroy() {
      this.destroyed = true;
    },
  });
}

function fixture(
  t,
  resolve = async (url, limit) => ({ id: 'livevideo01', title: url, height: limit - 120 }),
) {
  const runs = [];
  const worker = createLiveWorker(resolve, (source, signal, push) => {
    const exit = Promise.withResolvers();
    runs.push({ source, signal, push, exit });
    return exit.promise;
  });
  t.after(() => {
    const done = worker.stop();
    for (const run of runs) run.exit.resolve();
    return done;
  });
  return { worker, runs };
}

function progress(t, run, ms, start = 10) {
  while (ms >= 10000) {
    t.mock.timers.tick(10000);
    run.push(fragment(start++));
    ms -= 10000;
  }
  t.mock.timers.tick(ms);
}

test('one owner, one remux, last selection wins during slow termination', async (t) => {
  t.after(() => {
    saveLiveHeight(360);
    setChannelLiveEnabled(c, true);
  });
  const ordinary = acquireWorkerLock(process.env.DB_PATH);
  t.after(() => ordinary.close());
  const { worker, runs } = fixture(t);
  assert.throws(() => createLiveWorker(), /another worker/);
  assert.equal(worker.select(1), null);
  const first = worker.select(a);
  assert.equal(worker.select(a), first);
  await setImmediate();
  const [old] = runs;
  old.push(video.subarray(0, video.indexOf('moof') - 4));
  assert.equal(state().status, 'starting');
  const res = viewer();
  assert.equal(worker.join(first, res), 0);
  old.push(video.subarray(video.indexOf('moof') - 4));
  assert.equal(state().actual_height, 240);
  assert.equal(state().status, 'live');
  assert.ok(worker.join(first, res) > 0);
  saveLiveHeight(480);
  assert.equal(worker.select(a), first);
  assert.equal(state().actual_height, 240);
  const second = worker.select(b);
  const last = worker.select(c);
  assert(first < second && second < last);
  assert(res.destroyed && old.signal.aborted);
  old.push(video);
  await setImmediate();
  assert.equal(runs.length, 1);
  old.exit.reject(new Error('late exit'));
  await setImmediate();
  assert.equal(runs.length, 2);
  runs[1].push(video);
  assert.equal(state().channel_id, c);
  assert.match(state().title, /@three$/);
  assert.equal(state().actual_height, 360);
  assert.equal(worker.join(first, viewer()), 0);
  const current = viewer();
  assert.ok(worker.join(last, current) > 0);
  setChannelLiveEnabled(c, false);
  runs[1].push(video);
  assert(current.destroyed && runs[1].signal.aborted);
  assert.throws(() => createLiveWorker(), /another worker/);
  runs[1].exit.resolve();
  assert.equal(await worker.done, 'idle');
  assert.equal(state().generation, last + 1);
  const restart = fixture(t).worker;
  assert.equal(restart.select(c), null);
  assert.ok(restart.select(a) > last + 1);
});

test('late metadata cannot launch FFmpeg; disablement cancels startup without data', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 100000 });
  const pending = Promise.withResolvers();
  const { worker, runs } = fixture(t, async (url) => {
    if (url.endsWith('@one')) return pending.promise;
    return { title: 'selected', height: 360 };
  });
  worker.select(a);
  worker.select(b);
  pending.resolve({ title: 'stale', height: 360 });
  await setImmediate();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].source.title, 'selected');
  assert.equal(state().channel_id, b);
  setChannelLiveEnabled(b, false);
  t.mock.timers.tick(1000);
  assert(runs[0].signal.aborted);
  runs[0].exit.reject(new Error('cancelled'));
  await worker.done;
  assert.equal(state().status, 'idle');
  setChannelLiveEnabled(b, true);
});

test('queued control commands recheck deadline and availability before selection', (t) => {
  const { worker } = fixture(t);
  const now = Date.now();
  const before = state().generation;
  db.prepare(`INSERT INTO channel_live_status(channel_id,status,check_started_at,checked_at)
    VALUES (?,'live',?,?)`).run(a, now, now);
  assert.equal(worker.select(a, now), null);
  db.prepare("UPDATE channel_live_status SET status='offline' WHERE channel_id=?").run(a);
  assert.equal(worker.select(a, now + 5000), null);
  assert.equal(state().generation, before);
});

test('60 seconds from acceptance or playback heartbeat, independent of page activity', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 100000 });
  for (const playing of [false, true]) {
    const { worker, runs } = fixture(t);
    const gen = worker.select(a);
    await setImmediate();
    const [run] = runs;
    run.push(video);
    const res = viewer();
    assert.ok(worker.join(gen, res) > 0);
    progress(t, run, 59000);
    recordLiveActivity(true, playing && gen);
    if (playing) progress(t, run, 59000, 20);
    assert.equal(state().status, 'live');
    assert.ok(state().worker_fresh_until > Date.now());
    t.mock.timers.tick(1000);
    assert(run.signal.aborted && res.destroyed);
    run.exit.resolve();
    await worker.done;
    assert.equal(state().status, 'idle');
    assert.equal(state().worker_fresh_until, null);
    assert.ok(state().page_active_at);
  }
});

test('repeat selection at 59s renews the full grace period without restarting', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 100000 });
  const { worker, runs } = fixture(t);
  const generation = worker.select(a);
  await setImmediate();
  const [run] = runs;
  run.push(video);
  const res = viewer();
  assert.ok(worker.join(generation, res) > 0);
  progress(t, run, 59000);
  assert.equal(worker.select(a), generation);
  progress(t, run, 59999, 20);
  assert.equal(state().status, 'live');
  assert.equal(runs.length, 1);
  assert.ok(!run.signal.aborted && !res.destroyed);
  t.mock.timers.tick(1);
  assert.ok(run.signal.aborted && res.destroyed);
});

test('repeat selection checks expiry before the next timer tick', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 100000 });
  const { worker, runs } = fixture(t);
  const first = worker.select(a);
  await setImmediate();
  runs[0].push(video);
  t.mock.timers.tick(10000);
  recordLiveActivity(false, first);
  t.mock.timers.setTime(169999);
  assert.equal(worker.select(a), first);
  t.mock.timers.setTime(229999);
  const next = worker.select(a);
  assert.ok(next > first);
  assert.ok(runs[0].signal.aborted);
  assert.equal(worker.join(first, viewer()), 0);
  runs[0].exit.resolve();
  await setImmediate();
  runs[1].push(video);
  assert.ok(worker.join(next, viewer()) > 0);
});

test('live status follows keyframe loss and recovery without interrupting viewers', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 100000 });
  const { worker, runs } = fixture(t);
  const gen = worker.select(a);
  await setImmediate();
  const { push } = runs[0];
  push(video.subarray(0, video.indexOf('moof') - 4));
  push(fragment(0));
  const connected = viewer();
  assert.equal(worker.join(gen, connected), 1);
  assert.equal(state().status, 'live');
  push(fragment(30, { key: false }));
  assert.equal(state().status, 'starting');
  t.mock.timers.tick(6000);
  assert.equal(state().status, 'starting');
  assert.ok(state().worker_fresh_until > Date.now());
  assert.equal(worker.join(gen, viewer()), 0);
  push(fragment(31));
  assert.equal(state().status, 'live');
  assert.equal(state().generation, gen);
  assert.equal(worker.join(gen, viewer()), 1);
  assert.ok(!connected.destroyed);
});

function recoveryClock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 100000 });
  return async (ms) => {
    t.mock.timers.tick(ms);
    await setImmediate();
  };
}

test('truncated EOF starts recovery; switch during backoff cancels it', async (t) => {
  const tick = recoveryClock(t);
  const { worker, runs } = fixture(t);
  const gen = worker.select(a);
  await setImmediate();
  runs[0].push(video.subarray(0, 10));
  runs[0].exit.resolve();
  await tick(0);
  assert.equal(state().status, 'reconnecting');
  assert.equal(state().generation, gen + 1);
  await tick(2999);
  assert.equal(runs.length, 1);
  assert.equal(worker.select(b), gen + 2);
  await tick(1);
  runs[1].push(video);
  await tick(5000);
  assert.equal(state().channel_id, b);
  assert.equal(state().status, 'live');
  assert.equal(runs.length, 2);
});

test('only complete fragments refresh watchdog; wait for cleanup, fence late bytes', async (t) => {
  const tick = recoveryClock(t);
  const { worker, runs } = fixture(t);
  const gen = worker.select(a);
  await tick(0);
  const old = runs[0];
  await tick(19000);
  old.push(video);
  const viewers = [viewer(), viewer()];
  for (const v of viewers) assert.ok(worker.join(gen, v));
  await tick(19000);
  old.push(fragment(10).subarray(0, -1));
  assert.equal(state().status, 'live');
  await tick(1000);
  assert.equal(state().status, 'reconnecting');
  assert.ok(old.signal.aborted && viewers.every((v) => v.destroyed));
  assert.equal(recordLiveActivity(false, gen), false);
  assert.ok(recordLiveActivity(false, gen + 1));
  await tick(4000);
  assert.equal(runs.length, 1);
  old.exit.resolve();
  await tick(0);
  await tick(3000);
  runs[1].push(video);
  old.push(video);
  assert.equal(state().generation, gen + 1);
  assert.equal(state().status, 'live');
  assert.equal(worker.join(gen, viewer()), 0);
  for (const v of [viewer(), viewer()]) assert.ok(worker.join(gen + 1, v));
});

test('silent startup expires after 20 seconds and a new choice supersedes cleanup', async (t) => {
  const tick = recoveryClock(t);
  const { worker, runs } = fixture(t);
  const first = worker.select(a);
  await tick(0);
  runs[0].push(video.subarray(0, video.indexOf('moof') - 4));
  await tick(20000);
  assert.equal(state().status, 'reconnecting');
  assert.ok(runs[0].signal.aborted);
  assert.equal(worker.select(b), first + 2);
  await tick(5000);
  assert.equal(runs.length, 1);
  runs[0].exit.resolve();
  await tick(0);
  runs[1].push(video);
  assert.equal(state().channel_id, b);
  assert.equal(state().status, 'live');
});

test('EOF refreshes the same broadcast; confirmed end updates cache atomically', async (t) => {
  const tick = recoveryClock(t);
  const { worker, runs } = fixture(t, async (_url, _limit, _signal, id) =>
    id ? null : { id: 'livevideo01', title: 'news', height: 360 },
  );
  const gen = worker.select(a);
  await tick(0);
  runs[0].push(video);
  runs[0].exit.resolve();
  await tick(0);
  assert.equal(state().status, 'reconnecting');
  await tick(3000);
  await worker.done;
  assert.equal(state().status, 'ended');
  assert.equal(state().generation, gen + 1);
  assert.equal(state().worker_fresh_until, null);
  const cache = db.prepare('SELECT * FROM channel_live_status WHERE channel_id=?').get(a);
  assert.equal(cache.status, 'offline');
  assert.equal(cache.checked_at, Date.now());
  assert.equal(cache.title, null);
  assert.equal(runs.length, 1);
});

test('slow metadata leaves room for another attempt; late results cannot start FFmpeg', async (t) => {
  const tick = recoveryClock(t);
  const signals = [];
  const { worker, runs } = fixture(t, async (_url, height, signal) => {
    signals.push(signal);
    if (signals.length === 1) await once(signal, 'abort');
    return { id: 'livevideo01', title: 'news', height };
  });
  const gen = worker.select(a);
  await tick(21999);
  assert.equal(signals[0].aborted, false);
  await tick(1);
  assert.ok(signals[0].aborted);
  assert.equal(runs.length, 0);
  await tick(3000);
  runs[0].push(video);
  assert.equal(state().generation, gen + 1);
  assert.equal(state().status, 'live');
});

test('a viewer can finish startup after a minute with full per-stage timeouts', async (t) => {
  const tick = recoveryClock(t);
  let pending = Promise.withResolvers();
  const { worker, runs } = fixture(t, () => pending.promise);
  const gen = worker.select(a);
  const source = { id: 'livevideo01', height: 360, title: 'news' };
  await tick(21000);
  pending.resolve(source);
  await tick(0);
  await tick(19000);
  assert.equal(runs[0].signal.aborted, false);
  pending = Promise.withResolvers();
  runs[0].exit.reject(new Error('interrupted'));
  await tick(0);
  assert.ok(recordLiveActivity(false, gen + 1));
  await tick(3000);
  await tick(19000);
  pending.resolve(source);
  await tick(0);
  await tick(19000);
  runs[1].push(video);
  assert.equal(state().generation, gen + 1);
  assert.equal(state().status, 'live');
});

test('fragments without an initial keyframe cannot prolong startup indefinitely', async (t) => {
  const tick = recoveryClock(t);
  const { worker, runs } = fixture(t);
  worker.select(a);
  await tick(0);
  runs[0].push(video.subarray(0, video.indexOf('moof') - 4));
  await tick(15000);
  runs[0].push(fragment(0, { key: false }));
  await tick(5000);
  assert.equal(state().status, 'reconnecting');
  assert.ok(runs[0].signal.aborted);
});

test('Retry-After delays recovery but a single pause of a minute is rejected', async (t) => {
  const tick = recoveryClock(t);
  const { worker, runs } = fixture(t);
  worker.select(a);
  await tick(0);
  runs[0].exit.reject(Object.assign(new Error('source_refused'), { until: Date.now() + 8000 }));
  await tick(0);
  await tick(7999);
  assert.equal(runs.length, 1);
  await tick(1);
  assert.equal(runs.length, 2);
  runs[1].exit.reject(Object.assign(new Error('source_refused'), { until: Date.now() + 60000 }));
  assert.equal(await worker.done, 'error');
});

test('proxy failures and metadata stalls exhaust four retries even with a viewer', async (t) => {
  const tick = recoveryClock(t);
  for (const hang of [false, true]) {
    let calls = 0;
    const { worker } = fixture(t, async (_url, _limit, signal) => {
      calls++;
      if (hang && calls >= 2) await once(signal, 'abort');
      throw new Error('yt-dlp exited with code 1: proxy_connection_failed');
    });
    const gen = worker.select(a);
    await tick(0);
    for (const ms of [3000, 6000, 12000, 24000]) {
      assert.equal(state().status, 'reconnecting');
      assert.ok(recordLiveActivity(false, state().generation));
      await tick(ms);
      if (hang) await tick(22000);
    }
    assert.equal(await worker.done, 'error');
    assert.equal(state().generation, gen + 4);
    assert.equal(state().status, 'error');
    assert.equal(calls, 5);
  }
});

test('reselecting during recovery follows a new broadcast on the same channel', async (t) => {
  const tick = recoveryClock(t);
  const cache = db.prepare(`INSERT OR REPLACE INTO channel_live_status
    (channel_id,status,check_started_at,checked_at,youtube_id) VALUES (?,'live',1,?,?)`);
  t.after(() => db.prepare('DELETE FROM channel_live_status WHERE channel_id=?').run(b));
  const { worker, runs } = fixture(t, async (_url, height, _signal, id) => ({
    id,
    height,
    title: id,
  }));
  const select = () => worker.select(b, Date.now() + 5000);
  cache.run(b, Date.now(), 'livevideo01');
  const first = select();
  await tick(0);
  runs[0].push(video);
  runs[0].exit.resolve();
  await tick(0);
  assert.equal(state().status, 'reconnecting');
  assert.equal(select(), first + 1);
  cache.run(b, Date.now(), 'livevideo02');
  assert.equal(select(), first + 2);
  await tick(0);
  runs[1].push(video);
  await tick(3000);
  assert.deepEqual(
    runs.map((run) => run.source.id),
    ['livevideo01', 'livevideo02'],
  );
  assert.equal(state().title, 'livevideo02');
  assert.equal(state().status, 'live');
});

test('two fragments 16 seconds apart followed by EOF exhaust retries even with viewers', async (t) => {
  const tick = recoveryClock(t);
  const { worker, runs } = fixture(t);
  const first = worker.select(a);
  await tick(0);
  for (const [i, ms] of [3000, 6000, 12000, 24000, 0].entries()) {
    const run = runs[i];
    run.push(video.subarray(0, video.indexOf('moof') - 4));
    run.push(fragment(0));
    await tick(16000);
    run.push(fragment(1));
    assert.ok(recordLiveActivity(false, first + i));
    run.exit.resolve();
    await tick(0);
    assert.equal(state().status, ms ? 'reconnecting' : 'error');
    await tick(ms);
  }
  assert.equal(await worker.done, 'error');
  assert.equal(runs.length, 5);
});

test('a long gap or a batched burst does not count as stable playback', async (t) => {
  const tick = recoveryClock(t);
  const { worker, runs } = fixture(t);
  worker.select(a);
  await tick(0);
  runs[0].exit.reject(new Error('interrupted'));
  await tick(0);
  await tick(3000);
  const run = runs[1];
  run.push(video.subarray(0, video.indexOf('moof') - 4));
  run.push(fragment(0));
  await tick(11000);
  run.push(fragment(1));
  await tick(2000);
  run.push(fragment(2));
  await tick(2000);
  run.push(fragment(3));
  run.exit.resolve();
  await tick(0);
  await tick(3000);
  assert.equal(runs.length, 2);
  await tick(3000);
  runs[2].push(video);
  await tick(8000);
  runs[2].push(fragment(3));
  await tick(8000);
  runs[2].push(fragment(4));
  runs[2].exit.resolve();
  await tick(0);
  await tick(3000);
  assert.equal(runs.length, 3);
});

test('steady fragment delivery restores the initial retry delay', async (t) => {
  const tick = recoveryClock(t);
  const { worker, runs } = fixture(t);
  worker.select(a);
  await tick(0);
  runs[0].exit.reject(new Error('interrupted'));
  await tick(0);
  await tick(3000);
  const run = runs[1];
  run.push(video.subarray(0, video.indexOf('moof') - 4));
  for (let i = 0; i < 4; i++) {
    if (i) await tick(5000);
    run.push(fragment(i));
  }
  run.exit.resolve();
  await tick(0);
  await tick(3000);
  assert.equal(runs.length, 3);
});

test('brief bursts cannot keep renewing recovery', async (t) => {
  const tick = recoveryClock(t);
  const { worker, runs } = fixture(t);
  worker.select(a);
  await tick(0);
  for (const [i, ms] of [3000, 6000, 12000, 24000, 0].entries()) {
    runs[i].push(video);
    runs[i].exit.reject(new Error('url_expired'));
    await tick(0);
    await tick(ms);
  }
  assert.equal(await worker.done, 'error');
  assert.equal(state().status, 'error');
  assert.equal(runs.length, 5);
});

test('shutdown, disablement and inactivity cancel backoff without another start', async (t) => {
  const tick = recoveryClock(t);
  for (const action of ['stop', 'disable', 'inactive']) {
    const { worker, runs } = fixture(t);
    worker.select(a);
    await tick(0);
    runs[0].push(video);
    progress(t, runs[0], 59000);
    runs[0].exit.reject(new Error('interrupted'));
    await tick(0);
    assert.equal(state().status, 'reconnecting');
    if (action === 'stop') worker.stop();
    if (action === 'disable') setChannelLiveEnabled(a, false);
    await tick(1000);
    assert.equal(await worker.done, 'idle');
    assert.equal(state().status, 'idle');
    assert.equal(runs.length, 1);
    setChannelLiveEnabled(a, true);
  }
});

test('only explicit end metadata for the selected video confirms completion', async () => {
  const { resolveSource, remuxSource } = await import('../../src/infrastructure/live-source.ts');
  const signal = new AbortController().signal;
  const id = 'livevideo01';
  const resolve = async (live_status, videoId = id) => {
    const result = {
      id: videoId,
      live_status,
      title: 'News',
      formats: [
        {
          protocol: 'm3u8',
          url: 'https://private.invalid/expire/1/live',
          height: 360,
          vcodec: 'avc1.4',
          acodec: 'mp4a.40.2',
        },
      ],
    };
    await writeFile(
      join(h.temporaryDirectory, 'bin', 'yt-dlp'),
      `#!/bin/sh
case "$*" in
  *--flat-playlist*) exit 1 ;;
  *watch?v=${id}) echo '${JSON.stringify(result)}' ;;
  *) exit 1 ;;
esac
`,
    );
    return resolveSource('https://www.youtube.com/@one', 360, signal, id);
  };
  for (const status of ['was_live', 'post_live']) assert.equal(await resolve(status), null);
  await assert.rejects(resolve('was_live', 'livevideo02'), /unexpected stream/);
  await assert.rejects(resolve('not_live'), /unknown live status/);
  const source = await resolve('is_live');
  assert.equal(source.id, id);
  await assert.rejects(
    remuxSource(source, signal, () => {}),
    /url_expired/,
  );
  source.formats[0].url = 'https://private.invalid/live';
  await assert.rejects(
    remuxSource(source, signal, () => {}),
    /proxy_connection_failed/,
  );
});

test('opening a day-old live result checks its ID and marks a confirmed end offline', async (t) => {
  t.after(() => db.prepare('DELETE FROM channel_live_status WHERE channel_id=?').run(a));
  db.prepare(`INSERT OR REPLACE INTO channel_live_status
    (channel_id,status,check_started_at,checked_at,youtube_id) VALUES (?,'live',1,?,'livevideo01')`).run(
    a,
    Date.now() - 86400000,
  );
  const { worker, runs } = fixture(t, async (_url, _limit, _signal, id) => {
    assert.equal(id, 'livevideo01');
    return null;
  });
  assert.ok(worker.select(a, Date.now() + 5000));
  await worker.done;
  assert.equal(state().status, 'ended');
  assert.equal(runs.length, 0);
  assert.equal(
    db.prepare('SELECT status FROM channel_live_status WHERE channel_id=?').get(a).status,
    'offline',
  );
});

test('confirmed end preserves a newer broadcast in the same channel', async (t) => {
  t.after(() => db.prepare('DELETE FROM channel_live_status WHERE channel_id=?').run(a));
  const cache = db.prepare(`INSERT OR REPLACE INTO channel_live_status
    (channel_id,status,check_started_at,checked_at,youtube_id) VALUES (?,'live',1,?,?)`);
  cache.run(a, Date.now(), 'livevideo01');
  const pending = Promise.withResolvers();
  const { worker } = fixture(t, async (_url, _limit, _signal, id) => {
    assert.equal(id, 'livevideo01');
    return pending.promise;
  });
  worker.select(a);
  cache.run(a, Date.now(), 'livevideo02');
  pending.resolve(null);
  await worker.done;
  assert.equal(state().status, 'ended');
  assert.equal(
    db.prepare('SELECT youtube_id FROM channel_live_status WHERE channel_id=?').get(a).youtube_id,
    'livevideo02',
  );
});

test('CLI SIGTERM drains the actual child group while a normal download completes', async (t) => {
  const bin = join(h.temporaryDirectory, 'bin');
  const pidPath = join(bin, 'pid');
  await writeFile(
    join(bin, 'yt-dlp'),
    `#!/bin/sh
case "$*" in
  *--flat-playlist*) echo '{"entries":[{"id":"livevideo01","live_status":"is_live"}]}' ;;
  *--dump-json*) echo '{"id":"livevideo01","live_status":"is_live","title":"News","formats":[{"protocol":"m3u8","url":"https://example.org/live","height":360,"vcodec":"avc1.4","acodec":"mp4a.40.2"}]}' ;;
  *--merge-output-format*) echo 123 ;;
  *) exit 1 ;;
esac
`,
  );
  await writeFile(
    join(bin, 'ffmpeg'),
    `#!/bin/sh
echo $$ > "${pidPath}"
exec sleep 30
`,
    { mode: 0o755 },
  );
  const child = spawn(process.execPath, ['src/live-worker.ts']);
  t.after(() => child.kill());
  const closed = once(child, 'close');
  child.stdin.write(`${a}\n`);
  const [reply] = await once(child.stdout, 'data');
  assert.equal(JSON.parse(reply).generation, state().generation);
  for (let i = 0; i < 200; i++) {
    if (await readFile(pidPath).catch(() => null)) break;
    await setTimeout(20);
  }
  const pid = Number(await readFile(pidPath, 'utf8'));
  const { downloadVideo } = await import('../../src/infrastructure/ytdlp.ts');
  assert.equal(await downloadVideo('fakevideo01', h.mediaDirectory), 123);
  assert(process.kill(pid, 0));
  child.kill('SIGTERM');
  assert.deepEqual(await closed, [0, null]);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.equal(state().status, 'idle');
});
