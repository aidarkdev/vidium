/**
 * worker.ts — background worker entry point.
 *
 * Startup:
 *   node --env-file=.env src/worker.ts
 */

import { config } from './config.ts';
import {
  enqueue,
  createTake,
  isMediaReady,
  complete,
  completeMetadata,
  fail,
  resetStale,
  cancelPendingShorts,
} from './queue/repository.ts';
import {
  downloadVideo,
  downloadAudio,
  crawlChannel,
  fetchChapters,
  fetchMeta,
  setYtdlpLimit,
  canStartYtdlp,
  drainYtdlp,
} from './infrastructure/ytdlp.ts';
import { fetchFeed, fetchShortsFeed } from './infrastructure/rss.ts';
import {
  shortsCleanerEnabled,
  markShorts,
  prepareShortCleanup,
  removeShortFiles,
  finishShortCleanup,
} from './lib/shorts-cleaner.ts';
import { checkDisk, type DeletedFile } from './storage/disk.ts';
import { purgeExpired } from './lib/auth/sessions.ts';
import {
  setVideoStatus,
  setAudioStatus,
  setDurationIfZero,
  insertVideos,
  videoExists,
  setVideoChapters,
} from './catalog/video-mutations.ts';
import {
  getChannelById,
  getRssChannels,
  updateChannelYoutubeId,
  updateLastCrawled,
} from './catalog/channels.ts';
import { remuxAudio } from './infrastructure/ffmpeg.ts';
import { mediaSlots } from './infrastructure/ytdlp-executor.ts';
import type { DownloadDependencies } from './downloader/processor.ts';
import { createConsumers, type ConsumerDependencies } from './queue/consumer.ts';
import { createDispatcher, type DispatcherDependencies } from './queue/dispatcher.ts';
import type { JobGroup } from './queue/types.ts';
import { readLimits } from './queue/limits.ts';
import { acquireWorkerLock } from './queue/worker-lock.ts';
import { pollRss, type RssReaderDependencies } from './catalog/rss-reader.ts';
import { pollLiveChannels, recoverLiveChecks } from './catalog/live-discovery.ts';
import { pollShorts, type ShortsCleanerDependencies } from './catalog/shorts-cleaner.ts';

export interface WorkerRuntimeDependencies
  extends ConsumerDependencies,
    DispatcherDependencies,
    DownloadDependencies,
    RssReaderDependencies,
    ShortsCleanerDependencies {
  downloadVideo: typeof downloadVideo;
  downloadAudio: typeof downloadAudio;
  fetchChapters: typeof fetchChapters;
  drainYtdlp(): void;
  resetStale(): void;
  recoverLiveChecks(): void;
  pollLiveChannels: typeof pollLiveChannels;
  cancelPendingShorts(): void;
  checkDisk(
    onDeleted: (file: DeletedFile) => void,
    isDownloadActive: (youtubeId: string) => boolean,
  ): Promise<void>;
  purgeExpired(): void;
  setInterval(handler: () => void, timeout: number): unknown;
  clearInterval(id: unknown): void;
  log(...args: unknown[]): void;
}

export interface WorkerRuntime {
  start(): void;
  stop(signal: string): Promise<void>;
  runNextJob(group: JobGroup): Promise<boolean>;
  startRssPoll(): Promise<void> | undefined;
  startShortsPoll(): Promise<void> | undefined;
}

const POLL_INTERVAL_MS = 2000;
const RSS_INTERVAL_MS = 30 * 60 * 1000;
const SHORTS_INTERVAL_MS = 30 * 60 * 1000;
const DISK_CHECK_INTERVAL_MS = 5 * 60 * 1000;
const SESSION_PURGE_INTERVAL_MS = 60 * 60 * 1000;

const productionDependencies: WorkerRuntimeDependencies = {
  readLimits,
  setYtdlpLimit,
  canStartYtdlp,
  drainYtdlp,
  mediaDir: config.MEDIA_DIR,
  crawlInitial: config.CRAWL_INITIAL,
  enqueue,
  createTake,
  isMediaReady,
  complete,
  completeMetadata,
  videoExists,
  fetchMeta,
  fail,
  resetStale,
  recoverLiveChecks,
  pollLiveChannels,
  downloadVideo,
  downloadAudio,
  remuxAudio,
  fetch,
  crawlChannel,
  fetchChapters,
  fetchFeed,
  fetchShortsFeed,
  shortsCleanerEnabled,
  markShorts,
  cancelPendingShorts,
  prepareShortCleanup,
  removeShortFiles,
  finishShortCleanup,
  checkDisk,
  purgeExpired,
  setVideoStatus,
  setAudioStatus,
  setDurationIfZero,
  insertVideos,
  setVideoChapters,
  getChannelById,
  getRssChannels,
  updateChannelYoutubeId,
  updateLastCrawled,
  setInterval: (handler, timeout) => setInterval(handler, timeout),
  clearInterval: (id) => clearInterval(id),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log: (...args) => console.log(...args),
  error: (...args) => console.error(...args),
  fatal: (err) => {
    console.error('job loop crashed:', err);
    process.exit(1);
  },
};

export function createWorkerRuntime(
  dependencies: WorkerRuntimeDependencies = productionDependencies,
): WorkerRuntime {
  let lock: ReturnType<typeof acquireWorkerLock> | undefined;
  let stopping = false;
  let stopPromise: Promise<void> | undefined;
  const downloads = mediaSlots.map<DownloadDependencies>((slot) => ({
    mediaDir: dependencies.mediaDir,
    isMediaReady: dependencies.isMediaReady,
    setVideoStatus: dependencies.setVideoStatus,
    setAudioStatus: dependencies.setAudioStatus,
    setDurationIfZero: dependencies.setDurationIfZero,
    setVideoChapters: dependencies.setVideoChapters,
    remuxAudio: dependencies.remuxAudio,
    fetch: dependencies.fetch,
    error: dependencies.error,
    downloadVideo: (id, dir) => dependencies.downloadVideo(id, dir, slot),
    downloadAudio: (id, dir) => dependencies.downloadAudio(id, dir, slot),
    fetchChapters: (id) => dependencies.fetchChapters(id, slot),
  }));
  const dispatch = createDispatcher(dependencies, (index) => downloads[index]);
  const consumers = createConsumers(dependencies, () => stopping, dispatch);
  const { isDownloadActive } = consumers;
  let activeDiscovery: Promise<void> | undefined;
  let activeDisk: Promise<void> | undefined;
  let activePoll: Promise<void> | undefined;
  let activeShortsPoll: Promise<void> | undefined;
  const intervalIds: unknown[] = [];

  function startJobDrains() {
    consumers.startJobDrains();
    if (stopping || activeDiscovery) return;
    activeDiscovery = dependencies
      .pollLiveChannels(() => stopping)
      .catch(dependencies.fatal)
      .finally(() => {
        activeDiscovery = undefined;
      });
  }

  function startRssPoll(): Promise<void> | undefined {
    if (stopping) return undefined;
    if (activePoll) return activePoll;
    activePoll = pollRss(dependencies, () => stopping)
      .catch((err) => {
        dependencies.error(err);
      })
      .finally(() => {
        activePoll = undefined;
      });
    return activePoll;
  }

  function startShortsPoll(): Promise<void> | undefined {
    if (stopping || activeShortsPoll) return activeShortsPoll;
    activeShortsPoll = pollShorts(dependencies, () => stopping, isDownloadActive)
      .catch((err) => dependencies.error('Shorts cleaner failed:', err))
      .finally(() => {
        activeShortsPoll = undefined;
      });
    return activeShortsPoll;
  }

  function start(): void {
    if (lock || stopping) return;
    lock = acquireWorkerLock(config.DB_PATH);
    try {
      dependencies.resetStale();
      dependencies.recoverLiveChecks();
      dependencies.cancelPendingShorts();
    } catch (error) {
      lock.close();
      lock = undefined;
      throw error;
    }

    intervalIds.push(dependencies.setInterval(startJobDrains, POLL_INTERVAL_MS));
    intervalIds.push(dependencies.setInterval(() => void startRssPoll(), RSS_INTERVAL_MS));
    intervalIds.push(dependencies.setInterval(() => void startShortsPoll(), SHORTS_INTERVAL_MS));
    intervalIds.push(
      dependencies.setInterval(() => {
        if (stopping || activeDisk) return;
        activeDisk = dependencies
          .checkDisk(({ youtubeId, type }: DeletedFile) => {
            if (type === 'video') dependencies.setVideoStatus(youtubeId, 'none');
            else dependencies.setAudioStatus(youtubeId, 'none');
          }, isDownloadActive)
          .catch((err) => dependencies.error(err))
          .finally(() => {
            activeDisk = undefined;
          });
      }, DISK_CHECK_INTERVAL_MS),
    );
    intervalIds.push(
      dependencies.setInterval(() => {
        if (!stopping) dependencies.purgeExpired();
      }, SESSION_PURGE_INTERVAL_MS),
    );

    startRssPoll();
    if (dependencies.shortsCleanerEnabled()) startShortsPoll();
    startJobDrains();
    dependencies.log('worker started');
  }

  function stop(signal: string): Promise<void> {
    if (stopPromise) return stopPromise;
    stopping = true;
    for (const intervalId of intervalIds) dependencies.clearInterval(intervalId);
    dependencies.drainYtdlp();
    dependencies.log(`${signal} received; waiting for active work to finish`);

    stopPromise = Promise.allSettled([
      ...consumers.activeJobs(),
      activeDiscovery,
      activePoll,
      activeShortsPoll,
      activeDisk,
    ]).then(() => {
      lock?.close();
      dependencies.log('worker stopped cleanly');
    });
    return stopPromise;
  }

  return {
    start,
    stop,
    runNextJob(group) {
      if (lock || stopping) return consumers.runNextJob(group);
      // A standalone single-job run must also exclude startup recovery elsewhere.
      const single = acquireWorkerLock(config.DB_PATH);
      return consumers.runNextJob(group).finally(() => single.close());
    },
    startRssPoll,
    startShortsPoll,
  };
}

if (import.meta.main) {
  const runtime = createWorkerRuntime();

  process.on('SIGTERM', () => {
    void runtime.stop('SIGTERM').then(() => process.exit(0));
  });
  process.on('SIGINT', () => {
    void runtime.stop('SIGINT').then(() => process.exit(0));
  });

  runtime.start();
}
