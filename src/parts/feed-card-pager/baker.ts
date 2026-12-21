import { loadFeedPage } from '../../catalog/feed.ts';
import type { MediaStatus } from '../../catalog/video-types.ts';
import type { MediaKind, ViewerMode } from '../../lib/guest-access.ts';
import { t } from '../../pages/lang.ts';

interface FeedCardPagerBakeContext {
  id: string;
  lang: string;
  page?: number;
  activeTag?: string;
  activeChannelId?: number;
  viewerMode?: ViewerMode;
  showPolitics?: boolean;
}

export type FeedCardPagerState = ReturnType<typeof loadFeedPage> & {
  activeTag: string;
  activeChannelId: number;
  loading: boolean;
  error: string;
  pollingIds: string[];
  patchCardStatusUpdates: { id: string; videoStatus?: MediaStatus; audioStatus?: MediaStatus }[];
  localQueueItems: {
    uid: string;
    type: MediaKind;
    title: string;
    status: string;
    addedAt: number;
    entryId?: string;
  }[];
  strings: ReturnType<typeof strings>;
};

function strings(lang: string) {
  return {
    watch: t(lang, 'card.watch'),
    listen: t(lang, 'card.listen'),
    downloadVideo: t(lang, 'card.download.video'),
    downloadAudio: t(lang, 'card.download.audio'),
    queued: t(lang, 'card.queued'),
    promoteVideo: t(lang, 'card.promote.video'),
    promoteAudio: t(lang, 'card.promote.audio'),
    downloading: t(lang, 'card.downloading'),
    previous: t(lang, 'feed.page.previous'),
    next: t(lang, 'feed.page.next'),
    pagination: t(lang, 'feed.page.pagination'),
    loading: t(lang, 'feed.page.loading'),
    error: t(lang, 'feed.page.error'),
    queueStorageError: t(lang, 'media_queue.storage_error'),
    pageStatus: t(lang, 'feed.page.status'),
  };
}

export function bakeFeedCardPager(ctx: FeedCardPagerBakeContext): {
  id: string;
  state: FeedCardPagerState;
} {
  const activeChannelId = ctx.activeChannelId ?? 0;
  const activeTag = ctx.activeTag ?? 'all';
  const page = loadFeedPage(ctx.viewerMode ?? 'user', {
    page: ctx.page ?? 1,
    tag: activeTag,
    channelId: activeChannelId,
    showPolitics: ctx.showPolitics,
  });

  return {
    id: ctx.id,
    state: {
      ...page,
      activeTag,
      activeChannelId,
      loading: false,
      error: '',
      pollingIds: [],
      patchCardStatusUpdates: [],
      localQueueItems: [],
      strings: strings(ctx.lang),
    },
  };
}
