import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { processDownload } from '../../src/downloader/processor.ts';

const youtubeId = 'abcdefghijk';
const secret = 'https://user:secret@example.org/?sig=private';

async function fixture(t) {
  const mediaDir = await mkdtemp(join(tmpdir(), 'vidium-downloader-'));
  t.after(() => rm(mediaDir, { recursive: true, force: true }));
  for (const folder of ['videos', 'audio', 'thumbs']) await mkdir(join(mediaDir, folder));
  const events = [];
  const errors = [];
  const dependencies = {
    mediaDir,
    isMediaReady: () => false,
    setVideoStatus: (_, status) => events.push(`video:${status}`),
    setAudioStatus: (_, status) => events.push(`audio:${status}`),
    setDurationIfZero: (_, duration) => events.push(duration),
    fetchChapters: async () => [],
    setVideoChapters: () => events.push('chapters'),
    error: (...args) => errors.push(args),
  };
  return {
    mediaDir,
    events,
    errors,
    run: (type, overrides) =>
      processDownload({ ...dependencies, ...overrides }, { type, youtubeId }),
  };
}

for (const [kind, folder, ext] of [
  ['video', 'videos', 'mp4'],
  ['audio', 'audio', 'm4a'],
]) {
  const type = `download_${kind}`;
  const download = kind === 'video' ? 'downloadVideo' : 'downloadAudio';

  test(`${kind} rejects missing and empty files before publication and can retry`, async (t) => {
    const { mediaDir, events, run } = await fixture(t);
    const file = join(mediaDir, folder, `${youtubeId}.${ext}`);
    for (const empty of [false, true]) {
      await assert.rejects(
        run(type, {
          async [download]() {
            if (empty) await writeFile(file, '');
            return 10;
          },
        }),
        empty ? /empty media file/ : /ENOENT/,
      );
      assert.deepEqual(events.splice(0), [`${kind}:downloading`, `${kind}:none`]);
      assert.deepEqual(await readdir(join(mediaDir, folder)), []);
    }
    await run(type, {
      // A stale ready flag cannot substitute for a missing file during recovery.
      isMediaReady: () => true,
      async [download](id, dir) {
        await writeFile(join(dir, `${id}.${ext}`), 'media');
        return 42;
      },
      async remuxAudio(path) {
        assert.equal(path, file);
        events.push('remux');
      },
    });
    assert.deepEqual(events, [
      `${kind}:downloading`,
      ...(kind === 'audio' ? ['remux'] : []),
      `${kind}:ready`,
      42,
      'chapters',
    ]);
  });

  test(`${kind} stays ready after chapter fetch or persistence errors`, async (t) => {
    const { mediaDir, events, errors, run } = await fixture(t);
    const file = join(mediaDir, folder, `${youtubeId}.${ext}`);
    const fail = async () => {
      throw new Error(secret);
    };
    for (const operation of ['fetchChapters', 'setVideoChapters']) {
      await run(type, {
        async [download]() {
          events.push('download');
          await writeFile(file, 'media');
          return 0;
        },
        async remuxAudio() {},
        [operation]: fail,
      });
      assert.deepEqual(events.splice(0), [`${kind}:downloading`, 'download', `${kind}:ready`]);
      assert.equal(await readFile(file, 'utf8'), 'media');
    }
    assert.equal(errors.length, 2);
    assert.doesNotMatch(JSON.stringify(errors), /secret|private/);
  });
}

test('audio waits for remux and rejects failures and invalid final output', async (t) => {
  const { mediaDir, events, run } = await fixture(t);
  const file = join(mediaDir, 'audio', `${youtubeId}.m4a`);
  const downloadAudio = async () => {
    await writeFile(file, 'source');
    return 10;
  };
  await assert.rejects(
    run('download_audio', {
      downloadAudio,
      async remuxAudio() {
        throw new Error('ffmpeg failed');
      },
    }),
    /ffmpeg failed/,
  );
  assert.equal(await readFile(file, 'utf8'), 'source');
  assert.deepEqual(events.splice(0), ['audio:downloading', 'audio:none']);
  await assert.rejects(
    run('download_audio', {
      downloadAudio,
      remuxAudio: (path) => writeFile(path, ''),
    }),
    /empty media file/,
  );
  assert.deepEqual(events, ['audio:downloading', 'audio:none']);
});

test('thumbnail rejects network, HTTP and empty responses, then publishes once', async (t) => {
  const { mediaDir, run } = await fixture(t);
  const dir = join(mediaDir, 'thumbs');
  const path = join(dir, `${youtubeId}.jpg`);
  const download = (fetch) => run('download_thumbnail', { fetch });
  await assert.rejects(
    download(async () => {
      throw new Error(secret);
    }),
    { message: 'thumbnail fetch failed' },
  );
  await assert.rejects(
    download(async () => new Response('error', { status: 503 })),
    /503/,
  );
  await assert.rejects(
    download(async () => new Response('')),
    /empty thumbnail/,
  );
  assert.deepEqual(await readdir(dir), []);
  await download(async () => new Response('original'));
  await download(async () => assert.fail('existing thumbnail should be skipped'));
  assert.equal(await readFile(path, 'utf8'), 'original');
  assert.deepEqual(await readdir(dir), [`${youtubeId}.jpg`]);
});

test('empty thumbnail survives a failed fetch and is atomically replaced on retry', async (t) => {
  const { mediaDir, run } = await fixture(t);
  const file = join(mediaDir, 'thumbs', `${youtubeId}.jpg`);
  await writeFile(file, '');
  await assert.rejects(
    run('download_thumbnail', {
      fetch: async () => new Response('error', { status: 503 }),
    }),
    /503/,
  );
  assert.equal(await readFile(file, 'utf8'), '');
  await run('download_thumbnail', {
    async fetch() {
      assert.equal(await readFile(file, 'utf8'), '');
      return new Response('recovered');
    },
  });
  assert.equal(await readFile(file, 'utf8'), 'recovered');
});

test('thumbnail replaces a symlink without touching its target', async (t) => {
  const { mediaDir, run } = await fixture(t);
  const target = join(mediaDir, 'target');
  const file = join(mediaDir, 'thumbs', `${youtubeId}.jpg`);
  await writeFile(target, 'original');
  await symlink(target, file);
  await run('download_thumbnail', { fetch: async () => new Response('new') });
  assert.equal(await readFile(file, 'utf8'), 'new');
  assert.equal(await readFile(target, 'utf8'), 'original');
});

test('failed atomic thumbnail rename cleans up the temporary file', async (t) => {
  const { mediaDir, run } = await fixture(t);
  const dir = join(mediaDir, 'thumbs');
  await assert.rejects(
    run('download_thumbnail', {
      async fetch() {
        await mkdir(join(dir, `${youtubeId}.jpg`));
        return new Response('image');
      },
    }),
    { code: 'EISDIR' },
  );
  assert.deepEqual(await readdir(dir), [`${youtubeId}.jpg`]);
});
