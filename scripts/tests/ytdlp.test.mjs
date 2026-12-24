import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { processDownload } from '../../src/downloader/processor.ts';
import { runProcess } from '../../src/infrastructure/process.ts';
import { createExecutor, createRegistry } from '../../src/infrastructure/ytdlp-executor.ts';

function jar(value) {
  return `# Netscape HTTP Cookie File\n# test\n\n#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t0\tSID\t${value}\n`;
}

test('yt-dlp keeps arguments, accepts partial crawls and protects credentials', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vidium-ytdlp-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  Object.assign(process.env, {
    PATH: `${dir}:${process.env.PATH}`,
    HOST: '127.0.0.1',
    PORT: '3000',
    DB_PATH: join(dir, 'db'),
    MEDIA_DIR: dir,
    DISK_HIGH_WATERMARK: '0.8',
    DISK_LOW_WATERMARK: '0.6',
    YTDLP_PROXY: 'http://user:private-value@localhost:9000',
    PROXY_STATUS_PATH: join(dir, 'status'),
    YTDLP_COOKIES: join(dir, 'private cookies.txt'),
    CRAWL_INITIAL: '15',
    INVITE_CODE: 'yt-dlp-test-secret',
    SESSION_MAX_AGE: '60000',
    DEFAULT_LANG: 'ru',
  });
  await writeFile(process.env.YTDLP_COOKIES, jar('seed'));
  await writeFile(
    join(dir, 'yt-dlp'),
    `#!${process.execPath}
    const args = process.argv.slice(2);
    function check(flag, value) {
      if (args[args.indexOf(flag) + 1] !== value) process.exit(9);
    }
    check('--js-runtimes', 'node:' + process.execPath);
    check('--proxy', process.env.YTDLP_PROXY);
    const media = args.includes('--print') || (args.includes('--skip-download') && !args.includes('--playlist-items'));
    check('--cookies', process.env.MEDIA_DIR + '/ytdlp-cookies/' + (media ? 'media-1' : 'catalog') + '.txt');
    if (!args.includes('--ignore-config') || args.includes(process.env.YTDLP_COOKIES)) process.exit(9);
    if (args.includes('--playlist-items')) {
      check('--playlist-items', '2:15');
      if (!args.includes('--dump-single-json') || !args.includes('--ignore-errors')) process.exit(9);
      if (args.at(-1).includes('@large')) process.stdout.write(' '.repeat(32 * 1024 ** 2));
      if (args.at(-1).includes('@offline')) console.error('ProxyError: ' + process.env.YTDLP_PROXY);
      console.log(JSON.stringify({channel_id:'channel',entries:[
        null, {id:'abcdefghijk',title:'Title',upload_date:'20260401',duration:45},
        {id:'abcdefghijl',webpage_url:'https://www.youtube.com/shorts/abcdefghijl'}
      ]}));
      process.exitCode = 1;
    } else if (args.includes('--print')) {
      check('--print', 'after_move:%(duration)s');
      console.log(42);
    } else if (args.includes('--skip-download')) {
      check('--extractor-args', 'youtube:lang=ru');
      console.log(JSON.stringify({chapters:[
        null,
        {title:' Intro ',start_time:0,end_time:5.5},
        {title:'Collapsed',start_time:5.5,end_time:5.9},
        {title:'Next',start_time:'5.9',end_time:'6.1'}
      ]}));
    } else {
      console.error(args.join(' '));
      console.error(process.env.TEST_DIAGNOSTIC);
      console.log(process.env.YTDLP_PROXY);
      if (args.at(-1).endsWith('k')) process.exitCode = 3;
    }
  `,
    { mode: 0o755 },
  );
  const { crawlChannel, downloadVideo, downloadAudio, fetchChapters, fetchMeta, canStartYtdlp } =
    await import('../../src/infrastructure/ytdlp.ts');
  assert.deepEqual(await crawlChannel('https://www.youtube.com/@example', 2, 15), {
    channelYoutubeId: 'channel',
    entries: [{ youtubeId: 'abcdefghijk', title: 'Title', date: '2026-04-01', duration: 45 }],
  });
  assert.equal(await downloadVideo('abcdefghijk', dir), 42);
  assert.equal(await downloadAudio('abcdefghijk', dir), 42);
  assert.deepEqual(await fetchChapters('abcdefghijk'), [
    { title: 'Intro', start: 0, end: 5 },
    { title: 'Next', start: 5, end: 6 },
  ]);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const [diagnostic, category] of [
    ['ProxyError: Connection refused', 'proxy_connection_failed'],
    ['The provided YouTube account cookies are no longer valid', 'cookies_expired_or_invalid'],
    ['Sign in to confirm you’re not a bot', 'authentication_required'],
    ['HTTP Error 429: Too Many Requests', 'rate_limited'],
    ['Requested format is not available', 'format_unavailable'],
    ['No supported JavaScript runtime could be found', 'js_runtime_error'],
    ['Video unavailable', 'video_unavailable'],
    ['Connection reset by peer', 'network_error'],
    ['Something unexpected', 'unknown_error'],
  ]) {
    process.env.TEST_DIAGNOSTIC = `ERROR: ${diagnostic} https://example.org/?sig=secret`;
    await assert.rejects(fetchMeta('abcdefghijk'), {
      message: `yt-dlp exited with code 3: ${category}`,
    });
    now += 5000;
  }
  await assert.rejects(fetchMeta('abcdefghijl'), { message: 'yt-dlp returned invalid JSON' });
  const warn = t.mock.method(console, 'warn', () => {});
  await crawlChannel('https://www.youtube.com/@large', 2, 15);
  assert.equal(warn.mock.callCount(), 1);
  const [message] = warn.mock.calls[0].arguments;
  assert.match(message, /^yt-dlp large stdout: 33554\d{3} bytes \(limit 268435456\)$/);

  assert.equal(canStartYtdlp(), true);
  for (const delay of [5000, 10000]) {
    const partial = await crawlChannel('https://www.youtube.com/@offline', 2, 15);
    assert.equal(partial.entries[0].youtubeId, 'abcdefghijk');
    assert.equal(canStartYtdlp(), false);
    now += delay - 1;
    assert.equal(canStartYtdlp(), false);
    now++;
    assert.equal(canStartYtdlp(), true);
  }
  const statuses = [];
  const path = process.env.PATH;
  try {
    process.env.PATH = join(dir, 'missing-bin');
    await assert.rejects(
      processDownload(
        {
          mediaDir: dir,
          isMediaReady: () => false,
          downloadVideo,
          setVideoStatus: (_, status) => statuses.push(status),
        },
        { type: 'download_video', youtubeId: 'abcdefghijk' },
      ),
      { message: 'yt-dlp process error: ENOENT' },
    );
    assert.deepEqual(statuses, ['downloading']);
  } finally {
    process.env.PATH = path;
  }
  // ENOENT cannot establish that the tunnel recovered. Retain the 10s delay.
  now += 9999;
  assert.equal(canStartYtdlp(), false);
  now++;
  assert.equal(await downloadVideo('abcdefghijk', dir), 42);
  assert.equal(canStartYtdlp(), true);
});

test('cookie preparation failure keeps the probe cooldown until a real check', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vidium-probe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const seed = join(dir, 'seed');
  await writeFile(seed, jar('initial'));
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const registry = createRegistry(join(dir, 'db'), seed, true);
  const offline = () =>
    registry.execute('catalog', async () => {
      throw new Error('yt-dlp exited with code 1: proxy_connection_failed');
    });
  await assert.rejects(offline(), /proxy_connection_failed/);
  now += 5000;
  await unlink(seed);
  await unlink(join(dir, 'ytdlp-cookies', 'catalog.txt'));
  await assert.rejects(
    registry.execute('catalog', () => assert.fail('must not spawn')),
    /cookies unavailable/,
  );
  await writeFile(seed, jar('restored'));
  now += 4999;
  assert.equal(registry.canStart(), false);
  now++;
  await assert.rejects(offline(), /proxy_connection_failed/);
  now += 9999;
  assert.equal(registry.canStart(), false);
  now++;
  assert.equal(await registry.execute('media-1', async () => 'ok'), 'ok');
  assert.equal(registry.canStart(), true);
});

test('executors serialize per slot, persist separate updates and rotate from a read-only seed', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vidium-slots-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, 'seed');
  const db = join(dir, 'db');
  await writeFile(source, jar('initial'));
  const catalog = createExecutor('catalog', db, source);
  const media = createExecutor('media-1', db, source);
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const first = catalog(async (path) => {
    started.resolve(path);
    await gate.promise;
    await writeFile(path, jar('catalog update'));
    return 'ok';
  });
  const catalogPath = await started.promise;
  let secondStarted = false;
  const second = catalog(async (path) => {
    secondStarted = true;
    return readFile(path, 'utf8');
  });
  const mediaPath = await media(async (path) => {
    assert.equal(await readFile(path, 'utf8'), jar('initial'));
    await writeFile(path, jar('media update'));
    return path;
  });
  assert.notEqual(catalogPath, mediaPath);
  assert.equal(secondStarted, false);
  gate.resolve();
  await first;
  assert.equal(await second, jar('catalog update'));
  const read = (path) => readFile(path, 'utf8');
  assert.equal(await read(source), jar('initial'));
  assert.equal(await createExecutor('media-1', db, source)(read), jar('media update'));
  const jars = join(dir, 'ytdlp-cookies');
  assert.equal((await stat(jars)).mode & 0o777, 0o700);
  for (const name of await readdir(jars)) {
    assert.equal((await stat(join(jars, name))).mode & 0o777, 0o600);
  }
  await writeFile(catalogPath, jar('interrupted'));
  assert.equal(await catalog(read), jar('media update'));
  assert.equal(await media(read), jar('media update'));
  await media(async (path) => {
    await writeFile(source, jar('rotated'));
    await writeFile(path, jar('old session update'));
  });
  assert.equal(await catalog(read), jar('rotated'));
  await unlink(source);
  assert.equal(await media(read), jar('rotated'));
  await unlink(mediaPath);
  assert.equal(await media(read), jar('rotated'));
});

test('live and media workers never donate jars across processes and rotate independently', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vidium-live-slot-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, 'seed');
  const db = join(dir, 'db');
  const live = createExecutor('live', db, source);
  const media = createExecutor('media-1', db, source);
  const read = (path) => readFile(path, 'utf8');
  await writeFile(source, jar('first'));
  await media((path) => writeFile(path, jar('media')));
  await unlink(source);
  await assert.rejects(live(read), /cookies unavailable/);
  await writeFile(source, jar('first'));
  await media(async (path) => {
    assert.equal(await read(path), jar('media'));
    await live(async (livePath) => {
      assert.equal(await read(livePath), jar('first'));
      await writeFile(livePath, jar('live'));
    });
    await writeFile(source, jar('second'));
    assert.equal(await live(read), jar('second'));
    assert.equal(await read(path), jar('media'));
  });
  assert.equal(await media(read), jar('second'));
  await unlink(source);
  await unlink(join(dir, 'ytdlp-cookies', 'media-1.txt'));
  await assert.rejects(media(read), /cookies unavailable/);
  assert.equal(await live(read), jar('second'));
});

test('offline recovery uses an idle peer only, never a busy or malformed jar', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vidium-offline-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = join(dir, 'db');
  const source = join(dir, 'seed');
  const catalog = createExecutor('catalog', db, source);
  const media = createExecutor('media-1', db, source);
  const read = (path) => readFile(path, 'utf8');
  await writeFile(source, jar('old'));
  await catalog((path) => writeFile(path, jar('fresh')));
  await unlink(source);
  await catalog(async (path) => {
    assert.equal(await read(path), jar('fresh'));
    await assert.rejects(media(read), /cookies unavailable/);
  });
  await media(async (path) => {
    assert.equal(await read(path), jar('fresh'));
    await writeFile(path, jar('own'));
  });
  await writeFile(source, 'invalid replacement');
  assert.equal(await createExecutor('media-1', db, source)(read), jar('own'));
  await catalog((path) => writeFile(path, 'broken'));
  assert.equal(await catalog(read), jar('own'));
  await media((path) => writeFile(path, 'broken'));
  await catalog((path) => writeFile(path, 'broken'));
  await assert.rejects(media(read), /cookies unavailable/);
});

test('cookie failures are sanitized, never fall back to anonymous and release the slot', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vidium-secrets-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, 'private-name');
  const db = join(dir, 'db');
  const execute = createExecutor('catalog', db, source);
  const rejected = () =>
    assert.rejects(
      execute(() => assert.fail('must not spawn')),
      { message: 'yt-dlp cookies unavailable' },
    );
  await rejected();
  for (const bad of [
    'seed',
    '# Netscape HTTP Cookie File\n# comment\n',
    jar('value').split('\n').at(-2),
    jar('value').replace('TRUE', 'YES'),
    jar('value').replace('\t0\t', '\tNaN\t'),
    `${jar('value')}truncated\trow\n`,
  ]) {
    await writeFile(source, bad);
    await rejected();
  }
  await writeFile(source, jar('seed'));
  await assert.rejects(
    execute((path) =>
      runProcess(
        process.execPath,
        [
          '-e',
          `require('node:fs').writeFileSync(process.argv[1],'partial');setInterval(()=>{},1000)`,
          path,
        ],
        { timeoutMs: 250, maxStdoutBytes: 128 },
      ),
    ),
    /timed out/,
  );
  const path = await execute(async (path) => path);
  assert.equal(await readFile(path, 'utf8'), jar('seed'));
  await unlink(path);
  await symlink(source, path);
  await rejected();
  assert.equal(await readFile(source, 'utf8'), jar('seed'));
  await unlink(source);
  await rejected();
});

test('disabled cookies require no state directory', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vidium-anon-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const execute = createExecutor('catalog', join(dir, 'db'), '');
  await execute(async (path) => assert.equal(path, undefined));
  assert.deepEqual(await readdir(dir), []);
});

test('worker registry bounds live children, bypasses busy IDs and drains FIFO at limit one', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vidium-registry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const seed = join(dir, 'seed');
  await writeFile(seed, jar('seed'));
  const registry = createRegistry(join(dir, 'db'), seed);
  const starts = [];
  const binary = join(dir, 'yt-dlp');
  await writeFile(
    binary,
    `#!${process.execPath}
    const fs = require('node:fs');
    const dir = require('node:path').dirname(process.argv[1]);
    const token = dir+'/'+process.pid+'.live';
    fs.writeFileSync(token,process.argv[2]);
    const timer = setInterval(()=>{
      if(!fs.existsSync(dir+'/go')) return;
      fs.unlinkSync(token);
      clearInterval(timer);
      console.log(process.argv[2]);
    },10);`,
    { mode: 0o700 },
  );
  const start = (slot) =>
    registry.execute(slot, (path) => {
      starts.push(slot);
      return runProcess(binary, [path], { timeoutMs: 5000, maxStdoutBytes: 1024 });
    });
  const calls = ['media-1', 'media-1', 'catalog', 'media-2', 'media-3'].map(start);
  const end = Date.now() + 3000;
  while ((await readdir(dir)).filter((name) => name.endsWith('.live')).length !== 2) {
    assert.ok(Date.now() < end);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(starts, ['media-1', 'catalog']);
  registry.setLimit(1);
  await writeFile(join(dir, 'go'), '');
  const paths = await Promise.all(calls);
  assert.deepEqual(starts, ['media-1', 'catalog', 'media-1', 'media-2', 'media-3']);
  assert.equal(new Set(paths).size, 4);
  await assert.rejects(
    registry.execute('catalog', () =>
      runProcess(join(dir, 'absent'), [], { timeoutMs: 500, maxStdoutBytes: 10 }),
    ),
    /ENOENT/,
  );
  await assert.rejects(
    registry.execute('media-1', () =>
      runProcess(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
        timeoutMs: 100,
        maxStdoutBytes: 10,
      }),
    ),
    /timed out/,
  );
  assert.equal(await start('catalog'), paths[2]);
});

test('one discovery slot runs alongside a saturated queue without expanding its limit', async () => {
  const registry = createRegistry('', '');
  registry.setLimit(1);
  const catalog = Promise.withResolvers();
  const discovery = Promise.withResolvers();
  const starts = [];
  const run = (slot, gate) =>
    registry.execute(slot, async () => {
      starts.push(slot);
      await gate?.promise;
    });
  const calls = [
    run('catalog', catalog),
    run('media-1'),
    run('discovery', discovery),
    run('discovery'),
  ];
  await Promise.resolve();
  assert.deepEqual(starts, ['catalog', 'discovery']);
  assert.equal(registry.canDiscover(), false);
  catalog.resolve();
  await calls[1];
  assert.deepEqual(starts, ['catalog', 'discovery', 'media-1']);
  discovery.resolve();
  await Promise.all(calls);
  assert.deepEqual(starts, ['catalog', 'discovery', 'media-1', 'discovery']);
});

test('one permit serves both groups and recovers from a bounded tunnel outage', async (t) => {
  let now = 100;
  t.mock.method(Date, 'now', () => now);
  const registry = createRegistry('', '', true);
  registry.setLimit(1);
  for (const delay of [5000, 10000, 20000, 40000, 60000, 60000]) {
    await assert.rejects(
      registry.execute('catalog', async () => {
        throw new Error('yt-dlp exited with code 1: proxy_connection_failed');
      }),
      /proxy_connection_failed/,
    );
    now += delay - 1;
    assert.equal(registry.canStart(), false);
    assert.equal(registry.canDiscover(), false);
    now++;
    assert.equal(registry.canStart(), true);
  }
  const gate = Promise.withResolvers();
  const probe = registry.execute('media-1', () => gate.promise);
  assert.equal(registry.canStart(), false);
  assert.equal(registry.canDiscover(), false);
  const starts = [];
  async function group(slot) {
    for (let i = 0; i < 3; i++) {
      await registry.execute(slot, async () => starts.push(slot));
    }
  }
  const catalog = group('catalog');
  const media = group('media-2');
  gate.resolve('ok');
  await Promise.all([probe, catalog, media]);
  assert.deepEqual(starts, ['catalog', 'media-2', 'catalog', 'media-2', 'catalog', 'media-2']);
  await assert.rejects(
    registry.execute('media-1', async () => {
      throw new Error('yt-dlp exited with code 1: video_unavailable');
    }),
    /video_unavailable/,
  );
  assert.equal(registry.canStart(), true);
});

test('simultaneous initialization skips all busy donors and finds a dormant media-3 after restart', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vidium-donors-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const seed = join(dir, 'seed');
  const db = join(dir, 'db');
  await writeFile(seed, jar('seed'));
  const registry = createRegistry(db, seed);
  registry.setLimit(4);
  await registry.execute('media-3', (path) => writeFile(path, jar('fresh')));
  await unlink(seed);
  const restarted = createRegistry(db, seed);
  restarted.setLimit(4);
  const read = (path) => readFile(path, 'utf8');
  const slots = ['catalog', 'media-1', 'media-2'];
  assert.deepEqual(
    await Promise.all(slots.map((slot) => restarted.execute(slot, read))),
    slots.map(() => jar('fresh')),
  );
  await unlink(join(dir, 'ytdlp-cookies', 'media-2.txt'));
  const gate = Promise.withResolvers();
  const busy = ['catalog', 'media-1', 'media-3'].map((slot) =>
    restarted.execute(slot, () => gate.promise),
  );
  await assert.rejects(restarted.execute('media-2', read), /cookies unavailable/);
  gate.resolve();
  await Promise.all(busy);
  assert.equal(await restarted.execute('media-2', read), jar('fresh'));
});
