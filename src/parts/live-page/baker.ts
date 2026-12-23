import { liveChannels } from '../../catalog/live.ts';
import { t } from '../../pages/lang.ts';

export function bakeLivePage(lang: string) {
  const keys = [
    'title',
    'choose',
    'preview',
    'empty',
    'failed',
    'unknown',
    'checking',
    'offline',
    'error',
    'live',
    'current',
    'checked',
  ];
  return {
    id: 'live-page',
    state: {
      lang,
      labels: Object.fromEntries(keys.map((key) => [key, t(lang, `live.${key}`)])),
      channels: liveChannels(),
      patchChannelStatusUpdates: [],
      failed: false,
    },
  };
}
