const MODE_KEY = 'vidium.live.playbackMode';

function channelChanges(previous, rows) {
  const byId = new Map(previous.map((channel) => [channel.id, channel]));
  const channels = rows.map((row) => {
    if (row.status !== 'checking' && !(row.status === 'unknown' && row.pending)) return row;
    const old = byId.get(row.id);
    if (!old || old.status === 'checking') return row;
    return {
      ...row,
      status: old.status,
      title: old.title,
      checkedAt: old.checkedAt,
      checking: true,
    };
  });
  if (previous.length !== channels.length) return { channels };
  const updates = [];
  for (const [index, channel] of channels.entries()) {
    const old = previous[index];
    if (old.id !== channel.id || old.name !== channel.name) return { channels };
    if (
      old.status !== channel.status ||
      old.pending !== channel.pending ||
      old.checking !== channel.checking ||
      old.title !== channel.title ||
      old.checkedAt !== channel.checkedAt ||
      old.current !== channel.current
    ) {
      updates.push({ index, channel });
    }
  }
  return updates.length ? { patchChannelStatusUpdates: updates } : {};
}

// Safari 16 lacks AbortSignal.any(). Keep each deadline local to one request.
async function withTimeout(parent, ms, run) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (parent.aborted) abort();
  else parent.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, ms);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
    parent.removeEventListener('abort', abort);
  }
}

function request(url, parent, options) {
  return withTimeout(parent, 10000, async (signal) => {
    const response = await fetch(url, { ...options, signal });
    if (!response.ok) throw new Error('Live request failed', { cause: response.status });
    const data = await response.json();
    if (!data.ok) throw new Error('Invalid live response');
    return data;
  });
}

function post(body) {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

async function refresh(part, heartbeat = true) {
  clearTimeout(part.private.refreshTimer);
  part.private.controller?.abort();
  const controller = new AbortController();
  part.private.controller = controller;
  const { signal } = controller;
  const [activity, list] = await Promise.allSettled([
    heartbeat && request('/api/live/heartbeat', signal, post({ page: true, playing: false })),
    request('/api/live/channels', signal),
  ]);
  if (controller.signal.aborted) return;
  const channels = list.value?.channels;
  if (!Array.isArray(channels)) return part.set('failed', true);
  part.set({
    ...channelChanges(part.state.channels, channels),
    failed: activity.status === 'rejected',
  });
  if (activity.status === 'fulfilled' && channels.some((channel) => channel.pending))
    part.private.refreshTimer = setTimeout(() => refresh(part, false), 3000);
}

async function checkChannel(part, channelId) {
  const checks = part.private.checks;
  if (checks.has(channelId)) return;
  const controller = new AbortController();
  checks.set(channelId, controller);
  part.set('checkError', null);
  try {
    await request('/api/live/check', controller.signal, post({ channelId }));
    if (!controller.signal.aborted) await refresh(part, false);
  } catch (error) {
    if (!controller.signal.aborted)
      part.set('checkError', error.cause === 429 ? 'checkLimited' : 'checkFailed');
  } finally {
    if (checks.get(channelId) === controller) checks.delete(channelId);
  }
}

function stopCatalog(part) {
  for (const controller of part.private.checks.values()) controller.abort();
  part.private.checks.clear();
  clearInterval(part.private.timer);
  clearTimeout(part.private.refreshTimer);
  part.private.controller?.abort();
}

async function poll(part) {
  const local = part.private;
  if (local.selection || local.poll) return;
  const controller = new AbortController();
  local.poll = controller;
  try {
    const source = await request('/api/live/status', controller.signal);
    if (controller.signal.aborted || source.generation < local.generation) return;
    local.generation = source.generation;
    const { joining, watching: previous } = part.state;
    const watching = joining || previous ? !!source.channelId : previous;
    part.set({ source, watching, joining: false, statusFailed: false });
  } catch {
    if (!controller.signal.aborted) part.set({ joining: false, statusFailed: true });
  } finally {
    if (local.poll === controller) local.poll = null;
  }
}

async function select(part, channelId) {
  const local = part.private;
  if (local.selection) return;
  local.poll?.abort();
  local.poll = null;
  const controller = new AbortController();
  local.selection = controller;
  part.set({ switching: true, joining: false, switchError: null });
  try {
    const { generation } = await request(
      '/api/live/switch',
      controller.signal,
      post({ channelId }),
    );
    if (controller.signal.aborted) return;
    local.generation = generation;
    part.set({ watching: true, blocked: false, playbackError: null });
  } catch (error) {
    if (controller.signal.aborted) return;
    const message = error.cause === 409 ? 'retryChannel' : 'switchFailed';
    part.set('switchError', error.cause === 429 ? 'limited' : message);
  }
  local.selection = null;
  part.set('switching', false);
  poll(part);
}

function stopHeartbeat(part) {
  clearInterval(part.private.pulseTimer);
  part.private.pulse?.abort();
}

function syncPlayer(part) {
  const { source, watching, switching, joining } = part.state;
  const active = watching && source?.generation >= part.private.generation;
  const stream = active && source.status === 'live' ? source.generation : null;
  if (part.private.attemptGeneration !== stream || part.private.mode !== part.state.playbackMode) {
    part.private.attemptGeneration = stream;
    part.private.mode = part.state.playbackMode;
    part.private.failures = 0;
  }
  if (stream !== part.state.stream) {
    part.set({ height: 0, mediaStatus: stream ? 'starting' : null, stream });
  }
  part.refs.toggle.disabled = !watching && !switching && !source?.channelId;
  part.refs.toggle.textContent =
    part.state.labels[watching || switching || joining ? 'stop' : 'play'];
  syncPlayback(part);
}

function syncPlayback(part) {
  const { source, watching, stream, mediaStatus } = part.state;
  const waiting =
    watching &&
    source?.generation >= part.private.generation &&
    (source.status === 'starting' || source.status === 'reconnecting');
  const playing =
    stream &&
    (mediaStatus === 'playing' ||
      mediaStatus === 'waiting' ||
      (part.state.playbackMode === 'hls' && mediaStatus === 'starting'));
  part.set('heartbeat', waiting || playing ? source.generation : null);
  renderStatus(part);
}

function renderStatus(part) {
  const { source, labels, watching, blocked, switching, statusFailed, mediaStatus } = part.state;
  let key = source?.status ?? 'idle';
  if (switching || part.state.joining) key = 'starting';
  else if (statusFailed || key === 'error') key = 'unavailable';
  else if (key === 'idle') key = 'choose';
  else if (source.channelId && !watching)
    key = part.state.playbackError || (blocked || watching == null ? 'blocked' : 'stopped');
  else if (key === 'live') key = mediaStatus || 'starting';
  part.refs.indicator.textContent = labels[key];
}

function renderProgram(part) {
  const { channels, source, height } = part.state;
  const channel = channels.find((item) => item.id === source?.channelId);
  part.refs.program.textContent = channel?.name ?? '';
  const quality = height || source?.actualHeight;
  part.refs.quality.textContent = quality ? `${quality}p` : '';
}

function failPlayback(part) {
  part.set({
    watching: false,
    playbackError: part.state.playbackMode === 'hls' ? 'hlsFailed' : 'unavailable',
  });
}

async function probe(part, url, signal) {
  try {
    const res = await withTimeout(signal, 5000, (requestSignal) =>
      fetch(url, { signal: requestSignal }),
    );
    if (signal.aborted) return;
    if (res.ok) return part.set('mediaUrl', url);
    if (res.status === 401 || res.status === 403) return failPlayback(part);
  } catch {
    if (signal.aborted) return;
  }
  part.private.retry = setTimeout(() => probe(part, url, signal), 3000);
}

export default {
  onMount(part) {
    part.private.checks = new Map();
    part.private.generation = 0;
    const supported = !!part.refs.video.canPlayType('application/vnd.apple.mpegurl');
    let mode = 'mp4';
    try {
      if (supported && localStorage.getItem(MODE_KEY) === 'hls') mode = 'hls';
    } catch {
      // Storage can be disabled in private browsing.
    }
    part.set({ hlsSupported: supported, playbackMode: mode });
    part.private.mounted = true;
    part.set(
      'fullscreenAvailable',
      document.fullscreenEnabled === true &&
        typeof part.refs.player.requestFullscreen === 'function' &&
        typeof document.exitFullscreen === 'function',
    );
    const fullscreen = () =>
      part.set('fullscreen', document.fullscreenElement === part.refs.player);
    part.private.fullscreen = fullscreen;
    document.addEventListener('fullscreenchange', fullscreen);
    const visibility = () => {
      stopCatalog(part);
      if (document.hidden) return;
      refresh(part);
      poll(part);
      part.private.timer = setInterval(() => refresh(part), 15000);
    };
    part.private.visibility = visibility;
    document.addEventListener('visibilitychange', visibility);
    visibility();
    part.private.statusTimer = setInterval(() => {
      if (!document.hidden || part.state.watching) poll(part);
    }, 3000);
  },
  onDestroy(part) {
    document.removeEventListener('visibilitychange', part.private.visibility);
    document.removeEventListener('fullscreenchange', part.private.fullscreen);
    stopCatalog(part);
    clearInterval(part.private.statusTimer);
    part.private.poll?.abort();
    part.private.selection?.abort();
    stopHeartbeat(part);
    // The engine disables set() before onDestroy. Run the same media cleanup as Stop.
    this.state.stream(part, null);
  },
  events: {
    'change [name="live-mode"]'(part, event) {
      if (event.target.checked && !event.target.disabled)
        part.set('playbackMode', event.target.value);
    },
    'click [data-action="toggle"]'(part) {
      const joining = !part.state.watching && !part.state.switching && !part.state.joining;
      part.private.selection?.abort();
      part.private.selection = null;
      part.set({
        watching: false,
        joining,
        switching: false,
        blocked: false,
        switchError: null,
        playbackError: null,
      });
      if (joining) {
        // A visibility refresh may already be in flight with an older generation.
        part.private.poll?.abort();
        part.private.poll = null;
        poll(part);
      }
    },
    'click [data-action="switch"]'(part, event) {
      select(part, Number(event.target.dataset.id));
    },
    'click [data-action="check"]'(part, event) {
      checkChannel(part, Number(event.target.dataset.channelId));
    },
    'click [data-action="fullscreen"]'(part) {
      if (part.state.fullscreenAvailable) part.set('fullscreen', !document.fullscreenElement);
    },
  },
  state: {
    hlsSupported(part, supported) {
      part.refs.hls.disabled = !supported;
      part.refs.noHls.hidden = supported;
    },
    playbackMode(part, mode) {
      part.refs[mode].checked = true;
      if (part.private.mounted) {
        try {
          localStorage.setItem(MODE_KEY, mode);
        } catch {
          // Keep the choice in this tab.
        }
      }
      part.set({ stream: null, playbackError: null });
      syncPlayer(part);
    },
    fullscreenAvailable(part, available) {
      if (!available) part.refs.fullscreen.remove();
    },
    fullscreen(part, value) {
      part.refs.fullscreen.textContent = part.state.labels[value ? 'exit' : 'fullscreen'];
      if (value === (document.fullscreenElement === part.refs.player)) return;
      const change = value ? part.refs.player.requestFullscreen() : document.exitFullscreen();
      change.catch(() => part.private.fullscreen());
    },
    switchError(part, key) {
      part.refs.switchError.hidden = !key;
      part.refs.switchError.textContent = part.state.labels[key] || '';
    },
    checkError(part, key) {
      part.refs.checkError.hidden = !key;
      part.refs.checkError.textContent = part.state.labels[key] || '';
    },
    source(part, source, previous) {
      if (
        source.status === 'live' &&
        part.state.mediaStatus === 'interrupted' &&
        source.generation === part.state.stream
      )
        part.set('stream', null);
      if (source.channelId !== previous?.channelId) {
        for (const [index, channel] of part.state.channels.entries()) {
          if (
            channel.current ||
            channel.id === previous?.channelId ||
            channel.id === source.channelId
          )
            part.refs.list.children[index].outerHTML = part.templates.channelHtml(
              channel,
              part.state,
            );
        }
      }
      renderProgram(part);
      syncPlayer(part);
    },
    watching: syncPlayer,
    joining: syncPlayer,
    switching: syncPlayer,
    statusFailed: renderStatus,
    height: renderProgram,
    mediaStatus: syncPlayback,
    heartbeat(part, generation) {
      stopHeartbeat(part);
      if (!generation) return;
      const controller = new AbortController();
      part.private.pulse = controller;
      const beat = async () => {
        try {
          await request(
            '/api/live/heartbeat',
            controller.signal,
            post({ page: false, playing: true, generation }),
          );
        } catch {
          if (!controller.signal.aborted) poll(part);
        }
      };
      beat();
      part.private.pulseTimer = setInterval(beat, 15000);
    },
    stream(part, generation) {
      part.private.media?.abort();
      clearTimeout(part.private.retry);
      clearTimeout(part.private.deadline);
      const video = part.refs.video;
      if (video.hasAttribute('src')) {
        video.removeAttribute('src');
        video.load();
      }
      if (!generation) return;
      part.set('mediaUrl', null);
      const controller = new AbortController();
      part.private.media = controller;
      const { signal } = controller;
      if (part.state.playbackMode === 'hls') {
        part.private.deadline = setTimeout(() => failPlayback(part), 45000);
        return probe(part, `/live/hls/index.m3u8?generation=${generation}`, signal);
      }
      part.set('mediaUrl', `/live/stream?generation=${generation}`);
    },
    mediaUrl(part, url) {
      if (!url) return;
      const video = part.refs.video;
      const { signal } = part.private.media;
      const generation = part.state.stream;
      const listen = (name, handler) => video.addEventListener(name, handler, { signal });
      const measure = () => {
        if (video.videoHeight) part.set('height', video.videoHeight);
      };
      listen('loadedmetadata', measure);
      listen('resize', measure);
      listen('loadstart', () => part.set('mediaStatus', 'starting'));
      let stableTimer;
      const cancelStable = () => clearTimeout(stableTimer);
      signal.addEventListener('abort', cancelStable, { once: true });
      listen('playing', () => {
        clearTimeout(part.private.deadline);
        part.private.deadline = null;
        cancelStable();
        if (part.private.failures) {
          stableTimer = setTimeout(() => {
            part.private.failures = 0;
          }, 30000);
        }
        part.set('mediaStatus', 'playing');
      });
      listen('waiting', () => {
        cancelStable();
        if (part.state.playbackMode === 'hls' && !part.private.deadline)
          part.private.deadline = setTimeout(() => failPlayback(part), 45000);
        part.set('mediaStatus', 'waiting');
      });
      listen('pause', () => {
        // End-of-stream can dispatch pause before ended. Let the worker confirm it.
        if (video.paused && !video.ended && !video.error) part.set('watching', false);
      });
      const interrupted = (event, error) => {
        if (signal.aborted) return;
        console.warn('Live playback', {
          mode: part.state.playbackMode,
          generation,
          event: event.type,
          code: video.error?.code,
          readyState: video.readyState,
          networkState: video.networkState,
          exception: error?.name,
        });
        part.private.media.abort();
        clearTimeout(part.private.deadline);
        if (error?.name === 'NotAllowedError') return part.set({ blocked: true, watching: false });
        if (++part.private.failures >= 3) return failPlayback(part);
        part.set('mediaStatus', 'interrupted');
      };
      listen('error', interrupted);
      listen('ended', interrupted);
      video.src = url;
      video.play().catch((error) => interrupted({ type: 'play' }, error));
    },
    channels(part, channels) {
      part.refs.list.innerHTML = part.templates.channelsHtml(part.state);
      part.refs.empty.hidden = part.state.failed || channels.length > 0;
      renderProgram(part);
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
