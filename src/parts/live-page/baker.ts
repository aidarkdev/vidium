import { liveChannels } from '../../catalog/live.ts';
import { t } from '../../pages/lang.ts';

export function bakeLivePage(lang: string) {
  const keys = [
    'title',
    'choose',
    'play',
    'stop',
    'volume',
    'mode',
    'noHls',
    'hlsFailed',
    'fullscreen',
    'exit',
    'blocked',
    'stopped',
    'starting',
    'playing',
    'waiting',
    'reconnecting',
    'ended',
    'interrupted',
    'unavailable',
    'switchFailed',
    'retryChannel',
    'limited',
    'empty',
    'failed',
    'unknown',
    'offline',
    'error',
    'live',
    'current',
    'checked',
    'checking',
  ];
  return {
    id: 'live-page',
    state: {
      lang,
      labels: Object.fromEntries(keys.map((key) => [key, t(lang, `live.${key}`)])),
      channels: liveChannels(),
      patchChannelStatusUpdates: [],
      failed: false,
      source: null,
      watching: null,
      playbackMode: 'mp4',
      volume: 1,
    },
  };
}
