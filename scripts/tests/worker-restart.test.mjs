import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

test('worker unit drains then kills the whole cgroup', () => {
  const setup = fs.readFileSync('scripts/setup/apply-host-config.sh', 'utf8');
  const unit = setup
    .split('ExecStart=')
    .find((s) => s.split('[Install]')[0].includes('src/worker.ts'));
  assert.match(unit, /^KillMode=mixed$/m);
  assert.match(unit, /^TimeoutStopSec=30min$/m);
});

async function until(check) {
  const end = Date.now() + 10000;
  while (!check()) {
    if (Date.now() > end) assert.fail(`timeout: ${check}`);
    await delay(20);
  }
}

function alive(pid) {
  try {
    return !fs.readFileSync(`/proc/${pid}/status`, 'utf8').includes('State:\tZ');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
}

test('Linux: recover real claims, interrupted publication and ready chapter lookups', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const root = fs.mkdtempSync(join(tmpdir(), 'vidium-restart-'));
  const file = (name) => join(root, name);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['videos', 'audio', 'thumbs']) fs.mkdirSync(file(dir));
  Object.assign(process.env, {
    DB_PATH: file('db'),
    MEDIA_DIR: root,
    HOST: '127.0.0.1',
    PORT: '3000',
    DISK_LOW_WATERMARK: '0.6',
    DISK_HIGH_WATERMARK: '0.8',
    INVITE_CODE: 'restart-tests',
    SESSION_MAX_AGE: '60000',
    DEFAULT_LANG: 'en',
    CRAWL_INITIAL: '5',
    YTDLP_PROXY: '',
    YTDLP_COOKIES: '',
  });
  const { db } = await import('../../src/lib/db.ts');
  t.after(() => db.close());
  fs.writeFileSync(
    file('network.mjs'),
    `globalThis.fetch = async () => {
    if (process.env.HOLD === 'pool') await new Promise(resolve=>setTimeout(resolve,30000));
    return new Response('thumb');
  }`,
  );
  for (const binary of ['yt-dlp', 'ffmpeg']) {
    fs.writeFileSync(
      file(binary),
      `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv;
const id = args.at(-1).split('=').at(-1);
const output = args[args.indexOf('-o')+1];
const stage = args[1].endsWith('ffmpeg') ? 'remux' : args.includes('-o') ? 'download' : args.includes('--playlist-items') ? 'crawl' : 'chapters';
const path = output.replace('%(id)s',id).replace('%(ext)s',output.includes('/audio/')?'m4a':'mp4');
if (stage === 'download' && fs.existsSync(path)) process.exit(0);
if (stage === 'download') fs.writeFileSync(path+'.part','data');
const log = event => fs.appendFileSync(process.env.MEDIA_DIR+'/events',event+' '+process.pid+'\\n');
log(stage);
if (stage === process.env.HOLD || process.env.HOLD==='pool') setTimeout(()=>process.exit(1),30000);
else if(stage === 'remux') fs.writeFileSync(args.at(-1),'remuxed');
else if(stage === 'download') {fs.renameSync(path+'.part',path);log('publish');console.log(42)}
else console.log('{"chapters":[{"title":"start","start_time":0,"end_time":42}]}');
`,
      { mode: 0o700 },
    );
  }
  const args = ['--import', file('network.mjs'), 'src/worker.ts'];
  const env = { ...process.env, PATH: root };
  const events = (name) =>
    fs
      .readFileSync(file('events'), 'utf8')
      .split('\n')
      .filter((line) => line.startsWith(`${name} `))
      .map((line) => Number(line.split(' ')[1]));
  const row = () =>
    db.prepare('SELECT status, attempts, priority FROM jobs ORDER BY id LIMIT 1').get();
  for (const [kind, hold, damage] of [
    ['video', 'download'],
    ['video', 'chapters'],
    ['audio', 'chapters'],
    ['video', 'chapters', 'missing'],
    ['video', 'chapters', 'empty'],
    ['audio', 'chapters', 'empty'],
    ['video', 'pool'],
  ]) {
    const pool = hold === 'pool';
    const count = pool ? 6 : 1;
    const path = file(kind === 'video' ? 'videos/restart0001.mp4' : 'audio/restart0001.m4a');
    fs.rmSync(path, { force: true });
    fs.writeFileSync(file('events'), '');
    db.exec(`DELETE FROM jobs; DELETE FROM videos;
      INSERT INTO videos(uid,youtube_id) VALUES ('v','restart0001'),('s','skipshort01');
      INSERT INTO jobs(type,payload,priority,attempts) VALUES
        ('download_${kind}','{"youtubeId":"restart0001"}',10,2)`);
    if (pool)
      db.exec(`INSERT INTO worker_limits VALUES(1,0,2,4);
      INSERT INTO videos(uid,youtube_id) VALUES ('a','restart0002'),('b','restart0003');
      INSERT INTO jobs(type,payload) VALUES
        ('download_video','{"youtubeId":"restart0002"}'),
        ('download_audio','{"youtubeId":"restart0003"}'),
        ('download_thumbnail','{"youtubeId":"restart0001"}'),
        ('download_thumbnail','{"youtubeId":"restart0002"}'),
        ('crawl_channel','{"channelId":1,"url":"https://youtube.com/@stub"}')`);
    let worker;
    let exit;
    function start(HOLD) {
      worker = spawn(process.execPath, args, { env: { ...env, HOLD }, stdio: 'ignore' });
      exit = once(worker, 'exit', { signal: AbortSignal.timeout(15000) });
    }
    function killChildren() {
      for (const pid of [
        ...events('download'),
        ...events('chapters'),
        ...events('remux'),
        ...events('crawl'),
      ]) {
        if (alive(pid)) process.kill(-pid, 'SIGKILL');
      }
    }
    start(hold);
    try {
      if (pool) {
        await until(() => events('crawl').length === 1);
        assert.equal(row().status, 'pending');
        assert.equal(
          db.prepare("SELECT count(*) n FROM jobs WHERE status='processing'").get().n,
          3,
        );
        db.exec('UPDATE worker_limits SET media_slots=3');
        await until(() => events('download').length === 3);
      } else await until(() => events(hold).length === 1);
      const pids = pool ? [...events('download'), ...events('crawl')] : events(hold);
      assert.equal(row().status, 'processing');
      assert.equal(row().attempts, 3);
      if (hold === 'download' || pool) assert.ok(fs.statSync(`${path}.part`).size);
      else
        assert.equal(
          db.prepare(`SELECT ${kind}_status AS state FROM videos WHERE uid='v'`).get().state,
          'ready',
        );
      db.exec(`UPDATE videos SET short_marked_at='2026' WHERE uid='s';
        INSERT INTO jobs(type,payload) VALUES ('download_audio','{"youtubeId":"skipshort01"}')`);
      const other = spawnSync(process.execPath, args, { env, timeout: 5000 });
      assert.match(other.stderr.toString(), /another worker is already running/);
      assert.equal(row().status, 'processing');
      assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n, count + 1);
      worker.kill('SIGKILL');
      await exit;
      // Detached helpers outlive Node; emulate systemd's final cgroup kill.
      assert.ok(pids.every(alive));
      killChildren();
      await until(() => !pids.some(alive));
      assert.ok(fs.existsSync(file('db.worker-lock')));
      if (damage === 'missing') fs.unlinkSync(path);
      if (damage === 'empty') fs.writeFileSync(path, '');
      if (pool) db.exec('UPDATE worker_limits SET media_slots=0,thumbnail_slots=0');
      start('');
      if (pool) {
        await until(
          () =>
            db.prepare("SELECT status FROM jobs WHERE type='crawl_channel'").get().status ===
            'done',
        );
        assert.equal(row().status, 'pending');
        assert.equal(row().attempts, 2);
        db.exec('UPDATE worker_limits SET thumbnail_slots=2');
        await until(
          () => db.prepare("SELECT count(*) n FROM jobs WHERE status='done'").get().n === 3,
        );
        assert.equal(row().status, 'pending');
        db.exec('UPDATE worker_limits SET media_slots=3');
      }
      await until(
        () => db.prepare("SELECT count(*) n FROM jobs WHERE status='done'").get().n === count,
      );
      worker.kill('SIGTERM');
      assert.equal((await exit)[0], 0);
      assert.deepEqual({ ...row() }, { status: 'done', attempts: 3, priority: 10 });
      assert.equal(db.prepare('SELECT count(*) n FROM jobs').get().n, count);
      if (pool) {
        assert.equal(events('publish').length, 3);
        assert.equal(events('remux').length, 1);
        assert.equal(db.prepare('SELECT count(*) n FROM jobs WHERE attempts=1').get().n, 5);
        continue;
      }
      assert.match(
        db.prepare("SELECT chapters_json FROM videos WHERE uid='v'").get().chapters_json,
        /start/,
      );
      assert.equal(events('publish').length, damage ? 2 : 1);
      assert.equal(events('download').length, hold === 'download' || damage ? 2 : 1);
      assert.equal(events('remux').length, kind === 'audio' ? (damage ? 2 : 1) : 0);
    } finally {
      worker.kill('SIGKILL');
      await exit;
      killChildren();
    }
  }
});
