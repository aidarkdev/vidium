export function words(...numbers) {
  const result = Buffer.alloc(numbers.length * 4);
  for (const [i, n] of numbers.entries()) result.writeUInt32BE(n, i * 4);
  return result;
}

function box(name, ...parts) {
  const size = 8 + parts.reduce((sum, p) => sum + p.length, 0);
  return Buffer.concat([words(size), Buffer.from(name), ...parts]);
}

// One sample per track, fixed defaults, controllable keyframes and payload size.
export function fragment(start, { key = true, size = 8, duration = 1 } = {}) {
  const track = (id, offset) =>
    box(
      'traf',
      box('tfhd', words(0x20038, id, duration * 90000, id === 1 ? size : 1, 0x1010000)),
      box('tfdt', words(0x1000000, 0, start * 90000)),
      box('trun', words(5, 1, offset, key ? 0x2000000 : 0x1010000)),
    );
  const moof = (offset) => box('moof', track(1, offset), track(2, offset + size));
  return Buffer.concat([moof(moof(0).length + 8), box('mdat', Buffer.alloc(size + 1, start))]);
}
