import {
  QUEUE_ITEM_ADDED_EVENT,
  mergeQueueStatuses,
  pendingStatuses,
  readQueue,
  removeQueueItem,
} from '../../static/js/media-queue.js';
import { itemsHtml } from './template.js';

const QUEUE_KNOWN_STORAGE_KEY = 'vidium:media-queue-known:v1';
const QUEUE_HINT_DURATION_MS = 5000;

function queueIsKnown(part) {
  if (part.private.queueKnown) return true;
  try {
    part.private.queueKnown = localStorage.getItem(QUEUE_KNOWN_STORAGE_KEY) === '1';
  } catch {
    part.private.queueKnown = false;
  }
  return part.private.queueKnown;
}

function clearQueueHintTimer(part) {
  clearTimeout(part.private.queueHintTimer);
  part.private.queueHintTimer = null;
}

function acknowledgeQueue(part) {
  part.private.queueKnown = true;
  try {
    localStorage.setItem(QUEUE_KNOWN_STORAGE_KEY, '1');
  } catch {
    // Keep the acknowledgement for the lifetime of this page.
  }
  clearQueueHintTimer(part);
}

function queueState(result) {
  if (result.error) return { storageError: true };
  return { items: result.items, storageError: false };
}

function stopPolling(part) {
  clearTimeout(part.private.pollTimer);
  part.private.pollTimer = null;
  part.private.pollAbort?.abort();
  part.private.pollAbort = null;
}

function isPending(item) {
  return pendingStatuses.has(item.status);
}

function schedulePoll(part, delay) {
  if (part.private.destroyed || !part.state.open || !part.state.items.some(isPending)) return;
  if (part.private.pollTimer || part.private.pollAbort) return;
  part.private.pollTimer = setTimeout(() => {
    part.private.pollTimer = null;
    void poll(part);
  }, delay);
}

async function poll(part) {
  const requested = part.state.items.filter(isPending);
  if (!requested.length) return;
  const ids = [...new Set(requested.map((item) => item.uid))];
  const controller = new AbortController();
  part.private.pollAbort = controller;

  try {
    const params = new URLSearchParams({ ids: ids.join(',') });
    const res = await fetch(`/api/status?${params}`, { signal: controller.signal });
    if (!res.ok) throw new Error('request failed');
    const statuses = await res.json();
    if (controller.signal.aborted) return;
    const next = queueState(mergeQueueStatuses(requested, statuses));
    part.private.pollErrorReported = false;
    if (
      next.storageError ||
      part.state.storageError ||
      JSON.stringify(next.items) !== JSON.stringify(part.state.items)
    ) {
      part.set(next);
    }
  } catch (error) {
    if (error?.name === 'AbortError') return;
    if (!part.private.pollErrorReported) {
      console.warn('Media queue polling failed; retrying', error);
      part.private.pollErrorReported = true;
    }
  } finally {
    if (part.private.pollAbort === controller) {
      part.private.pollAbort = null;
      schedulePoll(part, 5000);
    }
  }
}

export default {
  events: {
    'click [data-action="open"]': (part) => {
      acknowledgeQueue(part);
      part.set({ ...queueState(readQueue()), queueHintActive: false, open: true });
    },
    'click [data-action="close"]': (part) => {
      part.set('open', false);
    },
    'click [data-action="remove"]': (part, event) => {
      const button = event.target.closest('[data-action="remove"]');
      const { uid, type } = button.dataset;
      const target = part.state.items.find((item) => item.uid === uid && item.type === type);
      if (target) part.set(queueState(removeQueueItem(target)));
    },
  },
  state: {
    storageError: (part) => {
      part.refs.items.innerHTML = itemsHtml(part.state);
    },
    items: (part) => {
      part.refs.items.innerHTML = itemsHtml(part.state);
      schedulePoll(part, 0);
    },
    queueHintActive: (part, active) => {
      part.refs.openButton.classList.toggle('media-queue-open-hint', active);
    },
    open: (part, open) => {
      if (open) {
        if (!part.refs.dialog.open) part.refs.dialog.showModal();
        schedulePoll(part, 0);
      } else {
        stopPolling(part);
        if (part.refs.dialog.open) part.refs.dialog.close();
      }
    },
  },
  onMount: (part) => {
    part.private.onQueueItemAdded = () => {
      if (part.state.open) part.set(queueState(readQueue()));
      if (queueIsKnown(part)) return;
      clearQueueHintTimer(part);
      part.set('queueHintActive', true);
      part.private.queueHintTimer = setTimeout(() => {
        part.private.queueHintTimer = null;
        part.set('queueHintActive', false);
      }, QUEUE_HINT_DURATION_MS);
    };
    part.private.onKey = (event) => {
      if (event.key !== 'Escape' || !part.state.open) return;
      event.preventDefault();
      part.set('open', false);
    };
    window.addEventListener(QUEUE_ITEM_ADDED_EVENT, part.private.onQueueItemAdded);
    document.addEventListener('keydown', part.private.onKey);
  },
  onDestroy: (part) => {
    part.private.destroyed = true;
    window.removeEventListener(QUEUE_ITEM_ADDED_EVENT, part.private.onQueueItemAdded);
    document.removeEventListener('keydown', part.private.onKey);
    clearQueueHintTimer(part);
    stopPolling(part);
  },
};
