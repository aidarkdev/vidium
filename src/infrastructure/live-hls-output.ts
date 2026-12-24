import type { LiveBuffer } from './live-buffer.ts';

type Window = NonNullable<ReturnType<LiveBuffer['snapshot']>>;
type Fragment = Window['fragments'][number];
type Entry = { fragment: Fragment; longest: number; expires: number };
const TARGET = 5;

// One per generation. Retention starts at removal from a published playlist,
// not at ingestion: FFmpeg can deliver several fragments in a single burst.
export class LiveHlsOutput {
  #published = new Map<number, Entry>();
  #epoch?: number;

  read(
    window: Window | undefined,
    generation: number,
    resource: string,
    seq = 0,
    now = Date.now(),
  ) {
    if (!window) return { status: 503 };
    const { fragments, first, scale, init } = window;
    for (const [id, entry] of this.#published) {
      if (entry.expires <= now) this.#published.delete(id);
    }
    if (resource === 'init') return { status: 200, boxes: init };
    if (resource === 'segment') {
      const item = this.#published.get(seq)?.fragment ?? fragments[seq - first];
      if (!item) return { status: seq < first ? 410 : 404 };
      return { status: 200, boxes: [item.moof, item.mdat] };
    }

    const seconds = (f: Fragment) => Number(f.end - f.start) / scale;
    let start = fragments.length;
    let duration = 0;
    while (start && (duration < TARGET * 3 || fragments.length - start < 6)) {
      const f = fragments[--start];
      const next = fragments[start + 1];
      if (!f.key || (next && next.start !== f.end) || Math.round(seconds(f)) > TARGET)
        return { status: 503 };
      duration = Number(fragments[fragments.length - 1].end - f.start) / scale;
    }
    if (duration < TARGET * 3 || fragments.length - start < 6) return { status: 503 };
    const playlist = fragments.slice(start);
    const head = playlist[0].seq;
    // Retire segments that have left the window even if its replacement
    // cannot fit yet. Repeated 503s must never extend a retention deadline.
    for (const [id, entry] of this.#published) {
      if (id < head && entry.expires === Infinity)
        entry.expires = now + 1000 * (entry.longest + seconds(entry.fragment));
    }
    const retained = new Map(this.#published);
    for (const fragment of playlist) {
      const longest = Math.max(duration, retained.get(fragment.seq)?.longest ?? 0);
      retained.set(fragment.seq, { fragment, longest, expires: Infinity });
    }
    let bytes = 0;
    for (const { fragment } of retained.values())
      bytes += fragment.moof.length + fragment.mdat.length;
    if (bytes > 8 * 1024 * 1024 || retained.size > 256) return { status: 503 };
    this.#published = retained;
    this.#epoch ??= now - (1000 * Number(playlist[playlist.length - 1].end)) / scale;
    const date = new Date(this.#epoch + (1000 * Number(playlist[0].start)) / scale);
    const lines = [
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      `#EXT-X-TARGETDURATION:${TARGET}`,
      `#EXT-X-MEDIA-SEQUENCE:${head}`,
      `#EXT-X-MAP:URI="init.mp4?generation=${generation}"`,
      '#EXT-X-INDEPENDENT-SEGMENTS',
      `#EXT-X-PROGRAM-DATE-TIME:${date.toISOString()}`,
    ];
    for (const f of playlist) {
      lines.push(
        `#EXTINF:${seconds(f).toFixed(9)},`,
        `segment.m4s?generation=${generation}&seq=${f.seq}`,
      );
    }
    return { status: 200, boxes: [Buffer.from(`${lines.join('\n')}\n`)] };
  }
}
