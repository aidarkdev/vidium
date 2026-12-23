function channelChanges(previous, channels) {
  if (previous.length !== channels.length) return { channels };
  const updates = [];
  for (const [index, channel] of channels.entries()) {
    const old = previous[index];
    if (old.id !== channel.id || old.name !== channel.name) return { channels };
    if (
      old.status !== channel.status ||
      old.title !== channel.title ||
      old.checkedAt !== channel.checkedAt ||
      old.current !== channel.current
    ) {
      updates.push({ index, channel });
    }
  }
  return updates.length ? { patchChannelStatusUpdates: updates } : {};
}

async function request(url, signal, options) {
  const response = await fetch(url, { ...options, signal });
  if (!response.ok) throw new Error('Live request failed');
  const data = await response.json();
  if (!data.ok) throw new Error('Invalid live response');
  return data;
}

async function refresh(part) {
  const controller = new AbortController();
  part.private.controller = controller;
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]);
  const [list, heartbeat] = await Promise.allSettled([
    request('/api/live/channels', signal),
    request('/api/live/heartbeat', signal, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ page: true, playing: false }),
    }),
  ]);
  if (controller.signal.aborted) return;
  const channels = list.value?.channels;
  if (!Array.isArray(channels)) return part.set('failed', true);
  part.set({
    ...channelChanges(part.state.channels, channels),
    failed: heartbeat.status === 'rejected',
  });
}

function stop(part) {
  clearInterval(part.private.timer);
  part.private.controller?.abort();
}

export default {
  onMount(part) {
    const visibility = () => {
      stop(part);
      if (document.hidden) return;
      refresh(part);
      part.private.timer = setInterval(() => refresh(part), 15000);
    };
    part.private.visibility = visibility;
    document.addEventListener('visibilitychange', visibility);
    visibility();
  },
  onDestroy(part) {
    document.removeEventListener('visibilitychange', part.private.visibility);
    stop(part);
  },
  state: {
    channels(part, channels) {
      part.refs.list.innerHTML = part.templates.channelsHtml(part.state);
      part.refs.empty.hidden = part.state.failed || channels.length > 0;
    },
    patchChannelStatusUpdates(part, updates) {
      for (const { index, channel } of updates) part.state.channels[index] = channel;
      for (const { index, channel } of updates) {
        part.refs.list.children[index].outerHTML = part.templates.channelHtml(channel, part.state);
      }
    },
    failed(part, failed) {
      part.refs.error.hidden = !failed;
      part.refs.empty.hidden = failed || part.state.channels.length > 0;
    },
  },
};
