import { MEDIA_QUEUE_STORAGE_KEY } from '../../static/js/media-queue.js';
import { fieldClass } from './template.js';

function setMsg(part, prefix, message, status) {
  part.set({ [`${prefix}Msg`]: message, [`${prefix}MsgStatus`]: status });
}

async function postJson(url, body, signal) {
  const res = await fetch(url, {
    signal,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    const error = new Error('request failed');
    error.userMessage = data.error;
    throw error;
  }
  return data;
}

function stopVideo(part) {
  clearTimeout(part.private.videoTimer);
  part.private.videoAbort?.abort();
  part.private.videoAbort = null;
  if (part.state.videoPending) part.set({ videoPending: false, videoMsg: '', videoMsgStatus: '' });
}

function finishVideo(part, message, status) {
  part.private.videoAbort = null;
  part.set({ videoPending: false, videoMsg: message, videoMsgStatus: status });
  if (status === 'ok') part.set('eventVideoReset', part.state.eventVideoReset + 1);
}

function scheduleVideoPoll(part, jobId, signal) {
  part.private.videoTimer = setTimeout(async () => {
    try {
      const res = await fetch(`/api/admin/video/job/${jobId}`, { signal });
      if (signal.aborted) return;
      if (res.status === 404) return finishVideo(part, part.state.videoMissing, 'error');
      if (!res.ok) throw new Error('status unavailable');
      const job = await res.json();
      if (signal.aborted) return;
      if (!job.ok) throw new Error('invalid response');
      if (job.status === 'pending' || job.status === 'processing') {
        const msg = job.status === 'pending' ? part.state.videoQueued : part.state.videoProcessing;
        setMsg(part, 'video', msg, '');
        scheduleVideoPoll(part, jobId, signal);
        return;
      }
      if (job.status === 'failed') return finishVideo(part, part.state.videoFailed, 'error');
      if (job.status !== 'done') throw new Error('invalid status');
      if (job.result === 'added') return finishVideo(part, part.state.videoAdded, 'ok');
      if (job.result === 'exists') return finishVideo(part, part.state.videoExists, 'warn');
      throw new Error('invalid result');
    } catch {
      if (!signal.aborted) finishVideo(part, part.state.videoPollError, 'error');
    }
  }, 2000);
}

export default {
  events: {
    'click [data-action="reload"]': (part) => part.set('eventReload', part.state.eventReload + 1),
    'submit [data-action="logout"]': (part) => {
      part.set('loggingOut', true);
    },
    'submit [data-action="add-channel"]': async (part, event) => {
      event.preventDefault();
      const form = event.target;
      setMsg(part, 'channel', '', '');
      try {
        const data = await postJson('/api/channel', {
          url: form.elements.url.value.trim(),
          displayName: form.elements.displayName.value.trim(),
          tags: form.elements.tags.value.trim(),
        });
        if (data.status === 'exists') {
          part.set('channelDetailsOpen', false);
          return setMsg(part, 'channel', part.state.channelExists, 'warn');
        }
        if (data.status !== 'added') throw new Error('invalid response');
        part.set({
          channelDetailsOpen: false,
          eventChannelReset: part.state.eventChannelReset + 1,
        });
        setMsg(part, 'channel', part.state.channelAdded, 'ok');
      } catch (error) {
        setMsg(part, 'channel', error.userMessage || part.state.channelError, 'error');
      }
    },
    'submit [data-action="add-video"]': async (part, event) => {
      event.preventDefault();
      if (part.state.videoPending) return;
      const url = event.target.elements.url.value.trim();
      const controller = new AbortController();
      part.private.videoAbort = controller;
      part.set({ videoPending: true, videoMsg: '', videoMsgStatus: '' });
      try {
        const data = await postJson('/api/video', { url }, controller.signal);
        if (controller.signal.aborted) return;
        if (data.status === 'exists') return finishVideo(part, part.state.videoExists, 'warn');
        if (data.status !== 'queued' || !Number.isSafeInteger(data.jobId) || data.jobId <= 0) {
          throw new Error('invalid response');
        }
        setMsg(part, 'video', part.state.videoQueued, '');
        scheduleVideoPoll(part, data.jobId, controller.signal);
      } catch (error) {
        if (!controller.signal.aborted)
          finishVideo(part, error.userMessage || part.state.videoError, 'error');
      }
    },
    'change [data-action="toggle-edit"]': (part, event) => {
      part.set('sidebarEdit', event.target.checked);
    },
    'change [data-action="toggle-politics"]': async (part, event) => {
      const previous = part.state.showPolitics;
      part.set({ showPolitics: event.target.checked, politicsPending: true, politicsError: '' });
      try {
        await postJson('/api/feed/politics', { showPolitics: part.state.showPolitics });
        part.set('eventReload', part.state.eventReload + 1);
      } catch {
        part.set({
          showPolitics: previous,
          politicsPending: false,
          politicsError: part.state.politicsErrorLabel,
        });
      }
    },
    'click [data-action="toggle-channel-details"]': (part, event) => {
      event.preventDefault();
      part.set('channelDetailsOpen', !part.state.channelDetailsOpen);
    },
    'click [data-action="toggle-video-details"]': (part, event) => {
      event.preventDefault();
      part.set('videoDetailsOpen', !part.state.videoDetailsOpen);
    },
    'click [data-ref="summary"]': (part, event) => {
      event.preventDefault();
      part.set('dropdownOpen', !part.state.dropdownOpen);
    },
  },
  state: {
    eventReload: () => location.reload(),
    showPolitics: (part, value) => {
      part.refs.politics.checked = value;
    },
    politicsPending: (part, value) => {
      part.refs.politics.disabled = value;
    },
    politicsError: (part, value) => {
      part.refs.politicsError.textContent = value;
    },
    loggingOut: (_part, value) => {
      if (!value) return;
      try {
        localStorage.removeItem(MEDIA_QUEUE_STORAGE_KEY);
      } catch {
        // Storage access must not prevent the native logout form submission.
      }
    },
    dropdownOpen: (part, value) => {
      if (!part.refs.dropdown || !part.refs.summary) return;
      if (!value) stopVideo(part);
      part.refs.dropdown.open = value;
      part.refs.summary.setAttribute('aria-expanded', value ? 'true' : 'false');
    },
    eventChannelReset: (part) => {
      part.root.querySelector('[data-action="add-channel"]')?.reset();
    },
    eventVideoReset: (part) => {
      part.root.querySelector('[data-action="add-video"]')?.reset();
    },
    channelMsg: (part, value) => {
      part.refs.channelMsg.textContent = value;
    },
    channelMsgStatus: (part, value) => {
      part.refs.channelMsg.className = fieldClass(value);
    },
    videoPending: (part, value) => {
      part.refs.videoSubmit.disabled = value;
      part.refs.videoUrl.disabled = value;
    },
    videoMsg: (part, value) => {
      part.refs.videoMsg.textContent = value;
    },
    videoMsgStatus: (part, value) => {
      part.refs.videoMsg.className = fieldClass(value);
    },
    channelDetailsOpen: (part, value) => {
      part.refs.channelDetails.open = value;
    },
    videoDetailsOpen: (part, value) => {
      if (!value) stopVideo(part);
      part.refs.videoDetails.open = value;
    },
  },
  onMount: (part) => {
    part.private.onPageHide = () => stopVideo(part);
    window.addEventListener('pagehide', part.private.onPageHide);
    part.private.onDocClick = (event) => {
      if (!part.refs.dropdown) return;
      if (!part.refs.dropdown.open) return;
      if (event.target instanceof Node && part.refs.dropdown.contains(event.target)) return;
      part.set('dropdownOpen', false);
    };
    part.private.onKey = (event) => {
      if (!part.refs.dropdown) return;
      if (event.key !== 'Escape') return;
      part.set('dropdownOpen', false);
    };
    document.addEventListener('click', part.private.onDocClick);
    document.addEventListener('keydown', part.private.onKey);
  },
  onDestroy: (part) => {
    window.removeEventListener('pagehide', part.private.onPageHide);
    stopVideo(part);
    document.removeEventListener('click', part.private.onDocClick);
    document.removeEventListener('keydown', part.private.onKey);
  },
};
