import type { ServerResponse } from 'node:http';

const MIB = 1024 * 1024;
const BUFFER_LIMIT = 8 * MIB;
const QUEUE_LIMIT = 4 * MIB;

function check(valid: boolean): asserts valid {
  if (!valid) throw new Error('Invalid or unsupported FFmpeg fMP4');
}

// Only ordinary 32-bit boxes, inside a bounded parent. Return payloads.
function children(parent: Buffer, type: string) {
  const matches: Buffer[] = [];
  for (let i = 0; i < parent.length; ) {
    check(parent.length - i >= 8);
    const size = parent.readUInt32BE(i);
    check(size >= 8 && size <= parent.length - i);
    if (parent.toString('latin1', i + 4, i + 8) === type) {
      check(matches.length < 2);
      matches.push(parent.subarray(i + 8, i + size));
    }
    i += size;
  }
  return matches;
}

function child(parent: Buffer, type: string) {
  const boxes = children(parent, type);
  check(boxes.length === 1);
  return boxes[0];
}

// Both experiment commands map AVC first, AAC second, with version 0 track headers.
function videoTimescale(moov: Buffer) {
  const tracks = children(moov.subarray(8), 'trak');
  check(tracks.length === 2);
  let scale = 0;
  for (const [i, track] of tracks.entries()) {
    const tkhd = child(track, 'tkhd');
    check(tkhd[0] === 0 && tkhd.readUInt32BE(12) === i + 1);
    const media = child(track, 'mdia');
    const mdhd = child(media, 'mdhd');
    check(mdhd[0] === 0 && mdhd.readUInt32BE(12) > 0);
    if (!i) scale = mdhd.readUInt32BE(12);
    check(child(media, 'hdlr').toString('latin1', 8, 12) === (i ? 'soun' : 'vide'));
    const stsd = child(child(child(media, 'minf'), 'stbl'), 'stsd');
    check(stsd.readUInt32BE(4) === 1);
    child(stsd.subarray(8), i ? 'mp4a' : 'avc1');
  }
  return scale;
}

function readRun(track: Buffer, id: number, offset: number) {
  const header = child(track, 'tfhd');
  // default-base-is-moof and explicit default duration, size and flags.
  check(header.length === 20 && header.readUInt32BE() === 0x20038 && header.readUInt32BE(4) === id);
  const time = child(track, 'tfdt');
  check(time.length === 12 && time.readUInt32BE() === 0x1000000);
  const start = time.readBigUInt64BE(4);
  const run = child(track, 'trun');
  check(run.length >= 12);
  const flags = run.readUInt32BE();
  const count = run.readUInt32BE(4);
  // Require data_offset, allow optional first-sample flags or per-sample flags.
  check((flags & ~0xf04) === 1 && (flags & 0x404) !== 0x404);
  check(count > 0 && count <= 65536 && run.readUInt32BE(8) === offset);
  let pos = 12;
  let first = header.readUInt32BE(16);
  if (flags & 4) {
    first = run.readUInt32BE(pos);
    pos += 4;
  }
  let ticks = 0;
  for (let i = 0; i < count; i++) {
    const duration = flags & 0x100 ? run.readUInt32BE(pos) : header.readUInt32BE(8);
    if (flags & 0x100) pos += 4;
    const size = flags & 0x200 ? run.readUInt32BE(pos) : header.readUInt32BE(12);
    if (flags & 0x200) pos += 4;
    if (flags & 0x400) {
      if (!i) first = run.readUInt32BE(pos);
      pos += 4;
    }
    if (flags & 0x800) pos += 4;
    check(duration > 0 && size > 0);
    ticks += duration;
    offset += size;
  }
  check(pos === run.length);
  // sample_depends_on == 2 and sample_is_non_sync_sample == 0.
  return { start, end: start + BigInt(ticks), key: (first & 0x3010000) === 0x2000000, offset };
}

function fragmentInfo(moof: Buffer) {
  const tracks = children(moof.subarray(8), 'traf');
  check(tracks.length === 2);
  const video = readRun(tracks[0], 1, moof.length + 8);
  const audio = readRun(tracks[1], 2, video.offset);
  return {
    moof,
    start: video.start,
    end: video.end,
    key: video.key,
    size: audio.offset - moof.length,
  };
}

type Fragment = ReturnType<typeof fragmentInfo> & { mdat: Buffer };

// One instance per FFmpeg process. Never reuse it across generations.
export class LiveBuffer {
  #header = Buffer.alloc(8);
  #box = this.#header;
  #used = 0;
  #init: Buffer[] = [];
  #pending?: ReturnType<typeof fragmentInfo>;
  #scale = 0;
  #lastEnd = 0n;
  #recent: Fragment[] = [];
  #bytes = 0;
  #viewers = new Set<ServerResponse>();
  #closed = false;
  #sequence = 0;

  // Synchronous read only. Share immutable box bytes, never the ring itself.
  snapshot() {
    if (this.#closed || this.#init.length !== 2) return;
    const first = this.#sequence - this.#recent.length + 1;
    return {
      init: this.#init.slice(),
      scale: this.#scale,
      first,
      fragments: this.#recent.map((fragment, i) => ({ ...fragment, seq: first + i })),
    };
  }

  get stats() {
    return {
      bytes: this.#bytes + this.#header.length,
      fragments: this.#recent.length,
      sequence: this.#sequence,
      viewers: this.#viewers.size,
    };
  }

  #evict() {
    const old = this.#recent.shift();
    check(!!old);
    this.#bytes -= old.moof.length + old.mdat.length;
  }

  #allocate() {
    const size = this.#header.readUInt32BE();
    const type = this.#header.toString('latin1', 4);
    const expected = ['ftyp', 'moov'][this.#init.length] ?? (this.#pending ? 'mdat' : 'moof');
    check(type === expected && size > 8);
    if (this.#pending) check(size === this.#pending.size && size <= 3 * MIB);
    else check(size <= 256 * 1024);
    while (this.#bytes + this.#header.length + size > BUFFER_LIMIT) this.#evict();
    this.#bytes += size;
    this.#box = Buffer.alloc(size);
    this.#header.copy(this.#box, 0, 0, 8);
  }

  push(chunk: Buffer) {
    check(!this.#closed);
    try {
      for (let i = 0; i < chunk.length; ) {
        const n = Math.min(this.#box.length - this.#used, chunk.length - i);
        chunk.copy(this.#box, this.#used, i, i + n);
        i += n;
        this.#used += n;
        if (this.#used !== this.#box.length) continue;
        if (this.#box === this.#header) this.#allocate();
        else {
          this.#accept(this.#box);
          this.#box = this.#header;
          this.#used = 0;
        }
      }
    } catch (error) {
      this.close();
      throw error;
    }
  }

  #accept(box: Buffer) {
    if (this.#init.length < 2) {
      if (this.#init.length) this.#scale = videoTimescale(box);
      else check(box.length >= 16 && box.length % 4 === 0);
      this.#init.push(box);
    } else if (!this.#pending) {
      this.#pending = fragmentInfo(box);
    } else {
      const info = this.#pending;
      this.#pending = undefined;
      check(info.start >= this.#lastEnd);
      this.#lastEnd = info.end;
      this.#recent.push({ ...info, mdat: box });
      this.#sequence++;
      for (const res of this.#viewers) this.#send(res, [info.moof, box]);
      // Bound object overhead even if a source claims sub-millisecond fragments.
      while (
        this.#recent.length > 128 ||
        (this.#recent.length && info.end - this.#recent[0].start > BigInt(30 * this.#scale))
      ) {
        this.#evict();
      }
    }
  }

  #disconnect(res: ServerResponse) {
    this.#viewers.delete(res);
    res.destroy();
  }

  #send(res: ServerResponse, boxes: Buffer[]) {
    try {
      for (const box of boxes) {
        // Node's HTTP queue is the only queue. Allow for chunked framing.
        if (res.destroyed || res.writableLength + box.length + 16 > QUEUE_LIMIT) {
          this.#disconnect(res);
          return false;
        }
        res.write(box);
      }
      return !res.destroyed && this.#viewers.has(res);
    } catch {
      // A failed socket must not terminate the shared source.
      this.#disconnect(res);
      return false;
    }
  }

  #joinStart(count: number) {
    let start = -1;
    let bytes = this.#init.reduce((sum, box) => sum + box.length, 1024);
    for (let i = this.#recent.length - 1; i >= 0; i--) {
      const fragment = this.#recent[i];
      bytes += fragment.moof.length + fragment.mdat.length + 32;
      if (bytes > QUEUE_LIMIT) break;
      if (fragment.key) {
        start = i;
        if (this.#recent.length - i >= count) break;
      }
    }
    return start;
  }

  get canJoin() {
    return this.#joinStart(1) >= 0;
  }

  // Zero leaves the response untouched. Null means the connection failed.
  join(res: ServerResponse, count = 5) {
    if (res.destroyed) return null;
    const start = this.#joinStart(count);
    if (start < 0) return 0;
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Cache-Control': 'no-store' });
    this.#viewers.add(res);
    res.once('close', () => this.#viewers.delete(res));
    res.once('error', () => this.#disconnect(res));
    const initial = this.#recent.slice(start);
    const sent = this.#send(res, [...this.#init, ...initial.flatMap((f) => [f.moof, f.mdat])]);
    return sent ? initial.length : null;
  }

  finish() {
    const complete = this.#sequence > 0 && !this.#used && !this.#pending;
    this.close();
    if (!complete) throw new Error('Truncated FFmpeg fMP4');
  }

  close() {
    this.#closed = true;
    this.#init = [];
    this.#recent = [];
    this.#pending = undefined;
    this.#box = this.#header = Buffer.alloc(0);
    this.#bytes = 0;
    for (const res of this.#viewers) res.destroy();
    this.#viewers.clear();
  }
}
