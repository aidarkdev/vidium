import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { LiveBuffer } from '../../src/infrastructure/live-buffer.ts';
import { LiveHlsOutput } from '../../src/infrastructure/live-hls-output.ts';
import { fragment, words } from './live-fragment.mjs';

const mib = 1024 * 1024;
const stream = execFileSync('ffmpeg', [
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
  '3',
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
const init = stream.subarray(0, stream.indexOf('moof') - 4);

test('HLS only publishes whole continuous keyframes and retains old URIs across bursts', () => {
  const live = new LiveBuffer();
  const hls = new LiveHlsOutput();
  const read = (seq, now = 0) => hls.read(live.snapshot(), 17, seq ? 'segment' : 'index', seq, now);
  assert.equal(read().status, 503);
  live.push(init);
  assert.deepEqual(Buffer.concat(hls.read(live.snapshot(), 17, 'init').boxes), init);
  live.push(fragment(0, { duration: 5 }));
  live.push(fragment(5, { duration: 5 }));
  const third = fragment(10, { duration: 5 });
  live.push(third.subarray(0, -1));
  assert.equal(read().status, 503);
  live.push(third.subarray(-1));
  assert.equal(read().status, 503);
  for (let i = 3; i < 6; i++) live.push(fragment(i * 5, { duration: 5 }));
  const snapshot = live.snapshot();
  snapshot.fragments.length = 0;
  assert.equal(live.stats.fragments, 6);
  const list = read().boxes[0].toString();
  assert.match(
    list,
    /^#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:5\n#EXT-X-MEDIA-SEQUENCE:1\n#EXT-X-MAP:URI="init.mp4\?generation=17"/,
  );
  assert.equal(
    list.match(/#EXTINF:5\.000000000,\nsegment.m4s\?generation=17&seq=[1-6]\n/g).length,
    6,
  );
  assert.match(list, /PROGRAM-DATE-TIME:1969-12-31T23:59:30.000Z/);
  assert.ok(!list.includes('ENDLIST'));
  assert.equal(read(7).status, 404);
  const old = read(1).boxes[1];
  for (let i = 6; i < 13; i++) live.push(fragment(i * 5, { duration: 5 }));
  assert.match(read().boxes[0].toString(), /MEDIA-SEQUENCE:8\n/);
  assert.equal(read(1, 34999).boxes[1], old);
  assert.equal(read(1, 35000).status, 410);
  assert.deepEqual(Buffer.concat(read(8).boxes), fragment(35, { duration: 5 }));
  assert.equal(live.stats.viewers, 0);
  live.close();
  assert.equal(read(8).status, 503);
  const next = new LiveBuffer();
  next.push(init);
  assert.equal(new LiveHlsOutput().read(next.snapshot(), 18, 'segment', 8).status, 404);
});

test('HLS rejects gaps, non-key starts and oversized durations without affecting MP4', () => {
  for (const [start, options, expected] of [
    [15, {}, 200],
    [16, {}, 503],
    [15, { key: false }, 503],
    [15, { duration: 6 }, 503],
  ]) {
    const live = new LiveBuffer();
    live.push(init);
    for (let i = 0; i < 5; i++) live.push(fragment(i * 3, { duration: 3 }));
    live.push(fragment(start, { duration: 3, ...options }));
    assert.equal(live.stats.fragments, 6);
    assert.equal(new LiveHlsOutput().read(live.snapshot(), 1, 'index').status, expected);
    assert.ok(live.canJoin);
  }
});

test('HLS recovers from overcommit after the promised retention period in the same generation', () => {
  const live = new LiveBuffer();
  live.push(init);
  const hls = new LiveHlsOutput();
  for (let i = 0; i < 6; i++)
    live.push(fragment(i * 2.5625, { size: 1.25 * mib, duration: 2.5625 }));
  const read = (now, seq) => hls.read(live.snapshot(), 1, seq ? 'segment' : 'index', seq, now);
  assert.match(read(0).boxes[0].toString(), /EXTINF:2\.562500000,/);
  const old = read(0, 1).boxes[1];
  live.push(fragment(15.375, { size: 1.25 * mib, duration: 2.5625 }));
  assert.equal(live.snapshot().first, 2);
  assert.equal(read(1000).status, 503);
  assert.equal(read(10000).status, 503);
  // 1s + 15.375s playlist + 2.5625s segment.
  assert.equal(read(18937, 1).boxes[1], old);
  assert.equal(read(18937).status, 503);
  assert.match(read(18938).boxes[0].toString(), /MEDIA-SEQUENCE:2\n/);
  assert.equal(read(18938, 1).status, 410);
  assert.ok(live.canJoin && live.stats.bytes <= 8 * mib);
});

class Viewer extends EventEmitter {
  destroyed = false;
  writableLength = 0;
  chunks = [];
  writeHead(status, headers) {
    assert.equal(status, 200);
    assert.deepEqual(headers, { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store' });
  }
  write(chunk) {
    this.chunks.push(chunk);
  }
  destroy() {
    this.destroyed = true;
    this.emit('close');
  }
}

test('FFmpeg bytes survive single-byte reads, a single read and a mid-stream join', () => {
  for (const step of [1, 37, stream.length]) {
    const live = new LiveBuffer();
    const viewer = new Viewer();
    for (let i = 0; i < stream.length; i += step) {
      live.push(stream.subarray(i, i + step));
      if (!live.stats.viewers) assert.equal(live.join(viewer), live.stats.fragments);
    }
    assert.equal(live.stats.fragments, 3);
    assert.deepEqual(Buffer.concat(viewer.chunks), stream);
    live.finish();
    assert(viewer.destroyed);
    assert.equal(live.stats.bytes, 0);
  }
});

test('per-sample flags override defaults and a socket write failure stays local', () => {
  const live = new LiveBuffer();
  live.push(init);
  const first = fragment(0);
  first.writeUInt32BE(0x401, first.indexOf('trun') + 4);
  live.push(first);
  const broken = new Viewer();
  const fast = new Viewer();
  assert.equal(live.join(broken), 1);
  assert.equal(live.join(fast), 1);
  broken.write = () => {
    throw new Error('socket failed');
  };
  const next = fragment(1);
  live.push(next);
  assert(broken.destroyed);
  assert.equal(live.stats.viewers, 1);
  assert.deepEqual(Buffer.concat(fast.chunks), Buffer.concat([init, first, next]));
  assert.throws(() => live.push(init), /fMP4/);
  assert(fast.destroyed);
  assert.equal(live.stats.bytes, 0);
});

test('invalid sizes, unsupported layouts and truncated generations fail closed', () => {
  for (const size of [0, 1, 7, 8, 0xffffffff]) {
    const live = new LiveBuffer();
    assert.throws(() => live.push(Buffer.concat([words(size), Buffer.from('ftyp')])), /fMP4/);
    assert.equal(live.stats.bytes, 0);
  }
  for (const [type, offset, value] of [
    ['trak', -4, 0xffffffff],
    ['mdhd', 16, 0],
    ['avc1', 0, 0],
    ['tfhd', 4, 1],
    ['trun', 8, 0xffffffff],
    ['trun', 12, 0],
    ['mdat', -4, 0xffffffff],
  ]) {
    const data = Buffer.from(stream);
    data.writeUInt32BE(value, data.indexOf(type) + offset);
    assert.throws(() => new LiveBuffer().push(data), /fMP4/, type);
  }
  for (const end of [0, 3, init.length, stream.indexOf('mdat') - 4, stream.length - 1]) {
    const live = new LiveBuffer();
    live.push(stream.subarray(0, end));
    assert.throws(() => live.finish(), /Truncated/);
    assert.equal(live.stats.bytes, 0);
  }
});

test('join backs up to a keyframe, refuses a lost keyframe and respects the 30-second window', () => {
  const live = new LiveBuffer();
  live.push(init);
  for (let i = 0; i < 6; i++) live.push(fragment(i * 5, { key: !i, duration: 5 }));
  assert.equal(live.stats.fragments, 6);
  const viewer = new Viewer();
  assert.equal(live.join(viewer), 6);
  live.push(fragment(30, { key: false, duration: 5 }));
  assert.equal(live.stats.fragments, 6);
  assert.equal(live.join(new Viewer()), 0);
  live.push(fragment(35, { duration: 31 }));
  assert.equal(live.stats.fragments, 0);
  assert.equal(viewer.chunks.length, 18);
  live.push(fragment(66));
  assert.equal(live.join(new Viewer()), 1);
  live.close();
});

test('eight-second GOPs allow a safe start with fewer than five retained fragments', () => {
  const live = new LiveBuffer();
  live.push(init);
  live.push(fragment(0, { key: false, duration: 8 }));
  assert.equal(live.canJoin, false);
  for (let i = 1; i < 5; i++) live.push(fragment(i * 8, { duration: 8 }));
  assert.equal(live.stats.fragments, 3);
  assert.equal(live.canJoin, true);
  assert.equal(live.join(new Viewer()), 3);
  live.close();
  assert.equal(live.canJoin, false);
});

test('timestamp rollback after complete eviction never reaches the viewer', () => {
  const live = new LiveBuffer();
  live.push(init);
  live.push(fragment(0));
  const viewer = new Viewer();
  live.join(viewer);
  live.push(fragment(1, { duration: 31 }));
  assert.equal(live.stats.fragments, 0);
  assert.throws(() => live.push(fragment(0)), /fMP4/);
  assert.equal(viewer.chunks.length, 6);
  assert(viewer.destroyed);
});

test('failed initial writes and queue overflow are distinct from an unavailable start', () => {
  const live = new LiveBuffer();
  live.push(stream);
  const broken = new Viewer();
  broken.write = () => {
    throw new Error('write failed');
  };
  const full = new Viewer();
  full.writableLength = 4 * mib;
  for (const viewer of [broken, full]) {
    assert.equal(live.join(viewer), null);
    assert(viewer.destroyed);
    assert.equal(live.stats.viewers, 0);
  }
  assert.equal(live.join(new Viewer()), 3);
  live.close();
});

test('reserve the entire incomplete box before reading data and evict by bytes', () => {
  const live = new LiveBuffer();
  live.push(init);
  const size = 2 * mib - 4096;
  for (let i = 0; i < 4; i++) live.push(fragment(i, { size }));
  assert.equal(live.stats.fragments, 4);
  const next = fragment(4, { size });
  live.push(next.subarray(0, -size));
  const reserved = live.stats.bytes;
  assert(reserved <= 8 * mib && reserved > 7 * mib);
  assert.equal(live.stats.fragments, 3);
  live.push(next.subarray(-size));
  assert.equal(live.stats.bytes, reserved);
  assert.equal(live.join(new Viewer()), 2);
  live.close();
});

test('repeated disconnects and queue overflows leave only the fast viewer', () => {
  const live = new LiveBuffer();
  live.push(init);
  live.push(fragment(0));
  const fast = new Viewer();
  live.join(fast);
  for (let i = 1; i <= 2000; i++) {
    const transient = new Viewer();
    live.join(transient);
    transient.destroy();
    const slow = new Viewer();
    live.join(slow);
    slow.writableLength = 4 * mib - 1;
    live.push(fragment(i));
    assert(slow.destroyed);
    assert.equal(live.stats.viewers, 1);
    assert(live.stats.fragments <= 30);
    assert(live.stats.bytes < 16384);
    assert.deepEqual(fast.chunks.pop().subarray(8), Buffer.alloc(9, i));
    fast.chunks.length = 0;
  }
  fast.emit('error', new Error('socket closed'));
  assert.equal(live.stats.viewers, 0);
});

test('generation switch releases pending data and rejects late writes from the old source', () => {
  const old = new LiveBuffer();
  old.push(stream);
  const previous = new Viewer();
  old.join(previous);
  old.push(fragment(3).subarray(0, -1));
  old.close();
  assert(previous.destroyed);
  assert.equal(old.stats.bytes, 0);
  assert.equal(old.stats.viewers, 0);
  assert.throws(() => old.push(stream));
  const live = new LiveBuffer();
  const next = new Viewer();
  const changed = Buffer.from(init);
  changed.writeUInt32BE(1, 12);
  live.push(changed);
  assert.equal(live.join(next), 0);
  live.push(fragment(0));
  assert.equal(live.join(next), 1);
  assert.deepEqual(Buffer.concat(next.chunks), Buffer.concat([changed, fragment(0)]));
  live.close();
});
