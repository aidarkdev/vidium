export const MEDIA_QUEUE_STORAGE_KEY = 'vidium:media-queue:v1';
export const QUEUE_ITEM_ADDED_EVENT = 'vidium:media-queue-item-added';
export const pendingStatuses = new Set(['queued', 'downloading']);
const UID_RE = /^[A-Za-z0-9_-]{16,22}$/;

export function validMediaType(type) {
  return type === 'video' || type === 'audio';
}

function itemKey(item) {
  return `${item.type}:${item.uid}`;
}

function sameEntry(a, b) {
  return a.addedAt === b.addedAt && a.entryId === b.entryId;
}

function normalizeItem(value) {
  if (!value || typeof value !== 'object') return null;
  if (typeof value.uid !== 'string' || !UID_RE.test(value.uid) || !validMediaType(value.type))
    return null;

  return {
    uid: value.uid,
    type: value.type,
    title: typeof value.title === 'string' && value.title.trim() ? value.title.trim() : value.uid,
    status: typeof value.status === 'string' && value.status ? value.status : 'none',
    addedAt: Number.isFinite(value.addedAt) ? value.addedAt : 0,
    ...(typeof value.entryId === 'string' && { entryId: value.entryId }),
  };
}

function normalizeItems(values) {
  const byKey = new Map();
  for (const value of values) {
    const item = normalizeItem(value);
    if (!item) continue;
    const key = itemKey(item);
    const current = byKey.get(key);
    if (!current || current.addedAt <= item.addedAt) byKey.set(key, item);
  }
  return [...byKey.values()].sort((a, b) => b.addedAt - a.addedAt);
}

export function readQueue() {
  let raw;
  try {
    raw = localStorage.getItem(MEDIA_QUEUE_STORAGE_KEY);
  } catch {
    return { error: 'unavailable' };
  }

  if (raw === null) return { items: [] };
  let values;
  try {
    values = JSON.parse(raw);
  } catch {
    return { error: 'invalid' };
  }
  return Array.isArray(values) ? { items: normalizeItems(values) } : { error: 'invalid' };
}

function writeQueue(items) {
  try {
    localStorage.setItem(MEDIA_QUEUE_STORAGE_KEY, JSON.stringify(items));
    return { items };
  } catch {
    return { error: 'unavailable' };
  }
}

export function addQueueItem(value) {
  const current = readQueue();
  if (current.error) return current;
  const item = normalizeItem(value);
  if (!item) return { error: 'invalid' };
  const previous = current.items.find((entry) => itemKey(entry) === itemKey(item));
  item.addedAt = Math.max(Date.now(), (previous?.addedAt ?? 0) + 1);
  // randomUUID is unavailable on plain HTTP.
  item.entryId = crypto.randomUUID?.() ?? crypto.getRandomValues(new Uint32Array(4)).join('-');
  const result = writeQueue(normalizeItems([...current.items, item]));
  if (!result.error) window.dispatchEvent(new CustomEvent(QUEUE_ITEM_ADDED_EVENT));
  return result;
}

export function removeQueueItem(target) {
  const current = readQueue();
  if (current.error) return current;
  const items = current.items.filter(
    (item) => itemKey(item) !== itemKey(target) || !sameEntry(item, target),
  );
  return items.length === current.items.length ? current : writeQueue(items);
}

export function mergeQueueStatuses(requested, statuses) {
  const current = readQueue();
  if (current.error) return current;
  const snapshot = new Map(requested.map((item) => [itemKey(item), item]));
  let changed = false;
  for (const item of current.items) {
    const original = snapshot.get(itemKey(item));
    if (!original || !sameEntry(original, item) || original.status !== item.status) continue;
    const status = statuses[item.uid]?.[item.type];
    if (typeof status !== 'string' || !status || status === item.status) continue;
    item.status = status;
    changed = true;
  }
  return changed ? writeQueue(current.items) : current;
}
