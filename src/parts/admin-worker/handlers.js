import { workerSummary } from './template.js';

async function updateWorker(part, limits) {
  if (part.state.workerBusy) return;
  const controller = new AbortController();
  part.private.request = controller;
  part.set({ workerBusy: true, errorMessage: '' });
  let result;
  try {
    const response = await fetch('/api/admin/worker-limits', {
      signal: controller.signal,
      method: limits ? 'POST' : 'GET',
      headers: limits ? { 'Content-Type': 'application/json' } : undefined,
      body: JSON.stringify(limits),
    });
    const data = await response.json();
    if (!response.ok || !data.ok || !data.limits || !data.processing)
      throw new Error('unavailable');
    result = { workerStatus: { limits: data.limits, processing: data.processing } };
  } catch {
    result = { errorMessage: part.state.errorLabel };
  }
  part.private.request = null;
  if (!controller.signal.aborted) part.set({ ...result, workerBusy: false });
}

export default {
  onMount(part) {
    // Baked state survives remounts, but an in-flight request belongs to one instance.
    part.set('workerBusy', false);
  },
  onDestroy(part) {
    part.private.request?.abort();
  },
  events: {
    'click [data-action="worker-save"]': (part) =>
      updateWorker(part, {
        media_slots: Number(part.refs.media_slots.value),
        thumbnail_slots: Number(part.refs.thumbnail_slots.value),
        ytdlp_limit: Number(part.refs.ytdlp_limit.value),
      }),
    'click [data-action="worker-reset"]': (part) => updateWorker(part, part.state.defaultLimits),
    'click [data-action="worker-refresh"]': (part) => updateWorker(part),
  },
  state: {
    errorMessage: (part, value) => {
      part.refs.workerError.textContent = value;
    },
    workerBusy: (part, value) => {
      part.refs.workerFields.disabled = value;
    },
    workerStatus: (part, value) => {
      part.refs.workerSummary.textContent = workerSummary(part.state);
      for (const key of Object.keys(part.state.defaultLimits))
        part.refs[key].value = String(value.limits[key]);
    },
  },
};
