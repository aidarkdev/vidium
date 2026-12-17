import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { processDownload } from '../../src/downloader/processor.ts';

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
  await writeFile(
    join(dir, 'yt-dlp'),
    `#!${process.execPath}
    const args = process.argv.slice(2);
    function check(flag, value) {
      if (args[args.indexOf(flag) + 1] !== value) process.exit(9);
    }
    check('--js-runtimes', 'node:' + process.execPath);
    check('--proxy', process.env.YTDLP_PROXY);
    check('--cookies', process.env.YTDLP_COOKIES);
    if (args.includes('--playlist-items')) {
      check('--playlist-items', '2:15');
      if (!args.includes('--dump-single-json') || !args.includes('--ignore-errors')) process.exit(9);
      if (args.at(-1).includes('@large')) process.stdout.write(' '.repeat(32 * 1024 ** 2));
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
      console.log(JSON.stringify({chapters:[null,{title:' Intro ',start_time:0,end_time:5.5}]}));
    } else {
      console.error(args.join(' '));
      console.error(process.env.TEST_DIAGNOSTIC);
      console.log(process.env.YTDLP_PROXY);
      if (args.at(-1).endsWith('k')) process.exitCode = 3;
    }
  `,
    { mode: 0o755 },
  );
  const { crawlChannel, downloadVideo, fetchChapters, fetchMeta } = await import(
    '../../src/infrastructure/ytdlp.ts'
  );
  assert.deepEqual(await crawlChannel('https://www.youtube.com/@example', 2, 15), {
    channelYoutubeId: 'channel',
    entries: [{ youtubeId: 'abcdefghijk', title: 'Title', date: '2026-04-01', duration: 45 }],
  });
  assert.equal(await downloadVideo('abcdefghijk', dir), 42);
  assert.deepEqual(await fetchChapters('abcdefghijk'), [{ title: 'Intro', start: 0, end: 5 }]);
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
  }
  await assert.rejects(fetchMeta('abcdefghijl'), { message: 'yt-dlp returned invalid JSON' });
  const warn = t.mock.method(console, 'warn', () => {});
  await crawlChannel('https://www.youtube.com/@large', 2, 15);
  assert.equal(warn.mock.callCount(), 1);
  const [message] = warn.mock.calls[0].arguments;
  assert.match(message, /^yt-dlp large stdout: 33554\d{3} bytes \(limit 268435456\)$/);

  const statuses = [];
  const path = process.env.PATH;
  try {
    process.env.PATH = join(dir, 'missing-bin');
    await assert.rejects(
      processDownload(
        {
          mediaDir: dir,
          downloadVideo,
          setVideoStatus: (_, status) => statuses.push(status),
        },
        { type: 'download_video', youtubeId: 'abcdefghijk' },
      ),
      { message: 'yt-dlp process error: ENOENT' },
    );
    assert.deepEqual(statuses, ['downloading', 'none']);
  } finally {
    process.env.PATH = path;
  }
});
