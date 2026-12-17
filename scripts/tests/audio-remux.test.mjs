import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const run = promisify(execFile);
const moduleUrl = new URL('../../src/infrastructure/ytdlp.ts', import.meta.url).href;

test('audio download remuxes DASH losslessly and preserves the source on failure', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vidium-audio-remux-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  await mkdir(bin);
  const fixture = join(dir, 'fixture.m4a');
  const audio = join(dir, 'audio');
  await mkdir(audio);
  const destination = join(audio, 'abcdefghijk.m4a');
  await run('ffmpeg', [
    '-nostdin',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:duration=1',
    '-c:a',
    'aac',
    '-movflags',
    '+frag_keyframe+empty_moov',
    fixture,
  ]);
  const original = await readFile(fixture);
  assert.ok(original.includes(Buffer.from('moof')));
  await writeFile(
    join(bin, 'yt-dlp'),
    '#!/bin/sh\ncp "$FIXTURE" "$DESTINATION"\nchmod 640 "$DESTINATION"\necho 1\n',
    { mode: 0o755 },
  );
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    FIXTURE: fixture,
    DESTINATION: destination,
    DB_PATH: join(dir, 'db'),
    MEDIA_DIR: dir,
    INVITE_CODE: 'audio-remux-test-secret',
    HOST: '127.0.0.1',
    PORT: '3000',
    DISK_HIGH_WATERMARK: '0.8',
    DISK_LOW_WATERMARK: '0.6',
    CRAWL_INITIAL: '15',
    SESSION_MAX_AGE: '604800000',
    DEFAULT_LANG: 'ru',
    YTDLP_PROXY: '',
    YTDLP_COOKIES: '',
  };
  const script = `import { downloadAudio } from ${JSON.stringify(moduleUrl)};
    import { remuxAudio } from './src/infrastructure/ffmpeg.ts';
    import { runAudioDownload } from './src/downloader/audio.ts';
    await runAudioDownload({
      mediaDir: process.env.MEDIA_DIR, downloadAudio, remuxAudio,
      setAudioStatus() {}, setDurationIfZero: (_, duration) => console.log(duration),
      fetchChapters: async () => [], setVideoChapters() {}, error: console.error,
    }, 'abcdefghijk');`;
  const result = await run(process.execPath, ['--input-type=module', '-e', script], { env });
  assert.equal(result.stdout.trim(), '1');
  const output = await readFile(destination);
  assert.equal(output.includes(Buffer.from('moof')), false);
  assert.ok(output.indexOf('moov') < output.indexOf('mdat'));
  assert.equal((await stat(destination)).mode & 0o777, 0o640);
  async function packetHashes(path) {
    const { stdout } = await run('ffprobe', [
      '-v',
      'error',
      '-show_packets',
      '-show_data_hash',
      'sha256',
      '-show_entries',
      'packet=data_hash',
      '-of',
      'json',
      path,
    ]);
    return JSON.parse(stdout).packets.map((packet) => packet.data_hash);
  }
  assert.deepEqual(await packetHashes(destination), await packetHashes(fixture));
  assert.deepEqual(await readdir(audio), ['abcdefghijk.m4a']);

  await writeFile(
    join(bin, 'ffmpeg'),
    '#!/bin/sh\nfor last do :; done\necho partial > "$last"\necho remux-failed >&2\nexit 1\n',
  );
  await chmod(join(bin, 'ffmpeg'), 0o755);
  await assert.rejects(
    run(process.execPath, ['--input-type=module', '-e', script], { env }),
    (err) => err.stderr.includes('remux failed') && !err.stderr.includes('remux-failed'),
  );
  assert.deepEqual(await readFile(destination), original);
  assert.deepEqual(await readdir(audio), ['abcdefghijk.m4a']);

  await writeFile(join(bin, 'ffmpeg'), '#!/bin/sh\nfor last do :; done\n: > "$last"\n');
  await assert.rejects(
    run(process.execPath, ['--input-type=module', '-e', script], { env }),
    /ffmpeg produced invalid audio/,
  );
  assert.deepEqual(await readFile(destination), original);
  assert.deepEqual(await readdir(audio), ['abcdefghijk.m4a']);
});
