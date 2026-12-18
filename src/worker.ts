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
} from './infrastructure/ytdlp.ts';
import { fetchFeed, fetchShortsFeed } from './infrastructure/rss.ts';
import {
  shortsCleanerEnabled,
  markShorts,
  prepareShortCleanup,
  removeShortFiles,
  finishShortCleanup,
} from './lib/shorts-cleaner.ts';
import { checkDisk, type DeletedFile } from './lib/disk.ts';
import { purgeExpired } from './lib/auth/sessions.ts';
import {
  setVideoStatus,
  setAudioStatus,
  setDurationIfZero,
  insertVideos,
  videoExists,
  setVideoChapters,
} from './lib/video-mutations.ts';
import {
  getChannelById,
  getRssChannels,
  updateChannelYoutubeId,
  updateLastCrawled,
} from './lib/channel.ts';
import { remuxAudio } from './infrastructure/ffmpeg.ts';
import { processDownload } from './downloader/processor.ts';
import { runChannelCrawl } from './catalog/crawler.ts';
import { runMetadata } from './catalog/add-video.ts';
import { pollRss } from './catalog/rss-reader.ts';
import { pollShorts } from './catalog/shorts-cleaner.ts';
import type { JobGroup, WorkerRuntimeDependencies, WorkerRuntime } from './worker-types.ts';
export type { WorkerRuntimeDependencies, WorkerRuntime } from './worker-types.ts';

const POLL_INTERVAL_MS = 2000;
const RSS_INTERVAL_MS = 30 * 60 * 1000;
const SHORTS_INTERVAL_MS = 30 * 60 * 1000;
const DISK_CHECK_INTERVAL_MS = 5 * 60 * 1000;
const SESSION_PURGE_INTERVAL_MS = 60 * 60 * 1000;

const productionDependencies: WorkerRuntimeDependencies = {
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

function parseJobPayload(payload: string) {
  try {
    return JSON.parse(payload);
  } catch {
    // JSON.parse errors can include fragments of the input.
    throw new Error('invalid job JSON');
  }
}

export function createWorkerRuntime(
  dependencies: WorkerRuntimeDependencies = productionDependencies,
): WorkerRuntime {
  let started = false;
  let stopping = false;
  let stopPromise: Promise<void> | undefined;
  const groups = ['catalog', 'media', 'thumbnail'] as const;
  const consumers = {
    catalog: dependencies.createTake('catalog'),
    media: dependencies.createTake('media'),
    thumbnail: dependencies.createTake('thumbnail'),
  };
  const active = new Map<JobGroup, Promise<boolean>>();
  let activeDisk: Promise<void> | undefined;
  let activePoll: Promise<void> | undefined;
  let activeShortsPoll: Promise<void> | undefined;
  // Track actual work independently of persisted jobs for both cleaners.
  const activeDownloads = new Map<number, string>();
  const intervalIds: unknown[] = [];

  function isDownloadActive(youtubeId: string): boolean {
    for (const id of activeDownloads.values()) {
      if (id === youtubeId) return true;
    }
    return false;
  }

  async function processNext(group: JobGroup): Promise<boolean> {
    if (stopping) return false;
    const job = consumers[group]();
    if (!job) return false;

    try {
      const data = parseJobPayload(job.payload);
      if (job.type === 'fetch_metadata') {
        await runMetadata(dependencies, job.id, data?.youtubeId);
        return true;
      }
      if (job.type === 'crawl_channel') {
        await runChannelCrawl(dependencies, data);
      } else {
        activeDownloads.set(job.id, data?.youtubeId);
        await processDownload(dependencies, { type: job.type, youtubeId: data?.youtubeId });
      }
      dependencies.complete(job.id);
    } catch (err) {
      const msg =
        job.type === 'fetch_metadata'
          ? 'metadata_failed'
          : err instanceof Error
            ? err.message
            : String(err);
      dependencies.fail(job.id, msg);
      dependencies.error(`job ${job.id} (${job.type}) failed:`, msg);
    } finally {
      activeDownloads.delete(job.id);
    }
    return true;
  }

  async function drain(group: JobGroup, once: boolean): Promise<boolean> {
    let processed = false;
    while (await processNext(group)) {
      processed = true;
      if (once || stopping) break;
    }
    return processed;
  }

  function startGroup(group: JobGroup, once: boolean): Promise<boolean> {
    if (stopping || active.has(group)) return Promise.resolve(false);
    const work = drain(group, once).finally(() => active.delete(group));
    active.set(group, work);
    return work;
  }

  function startJobDrains(): void {
    for (const group of groups) {
      startGroup(group, false).catch((err) => dependencies.fatal(err));
    }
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
    if (started || stopping) return;
    started = true;
    dependencies.resetStale();
    dependencies.cancelPendingShorts();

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
    dependencies.log(`${signal} received; waiting for active work to finish`);

    stopPromise = Promise.allSettled([
      ...active.values(),
      activePoll,
      activeShortsPoll,
      activeDisk,
    ]).then(() => {
      dependencies.log('worker stopped cleanly');
    });
    return stopPromise;
  }

  return {
    start,
    stop,
    runNextJob: (group) => startGroup(group, true),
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
