import { runMetadata } from '../catalog/add-video.ts';
import { runChannelCrawl } from '../catalog/crawler.ts';
import { processDownload } from '../downloader/processor.ts';
import { mediaSlots } from '../infrastructure/ytdlp-executor.ts';
import type { Job } from './types.ts';
import type { JobGroup, WorkerRuntimeDependencies, WorkerLimits } from '../worker-types.ts';

function parseJobPayload(payload: string) {
  try {
    return JSON.parse(payload);
  } catch {
    // JSON.parse errors can include fragments of the input.
    throw new Error('invalid job JSON');
  }
}

export function createConsumers(dependencies: WorkerRuntimeDependencies, stopping: () => boolean) {
  const groups = ['catalog', 'media', 'thumbnail'] as const;
  const consumers = {
    catalog: dependencies.createTake('catalog'),
    media: dependencies.createTake('media'),
    thumbnail: dependencies.createTake('thumbnail'),
  };
  const active = {
    catalog: new Map<number, Promise<boolean>>(),
    media: new Map<number, Promise<boolean>>(),
    thumbnail: new Map<number, Promise<boolean>>(),
  };
  let limits: WorkerLimits | undefined;
  // Media and thumbnail jobs can protect the same ID independently.
  const activeDownloads = new Map<number, string>();

  function isDownloadActive(youtubeId: string): boolean {
    for (const id of activeDownloads.values()) {
      if (id === youtubeId) return true;
    }
    return false;
  }

  async function processJob(job: Job, index: number): Promise<boolean> {
    let resource: unknown;
    try {
      const data = parseJobPayload(job.payload);
      if (job.type === 'fetch_metadata') {
        await runMetadata(dependencies, job.id, data?.youtubeId);
        return true;
      }
      if (job.type === 'crawl_channel') {
        await runChannelCrawl(dependencies, data);
      } else {
        if ('resource' in job && data?.youtubeId !== job.resource)
          throw new Error('invalid video ID');
        resource = job.resource;
        activeDownloads.set(job.id, data?.youtubeId);
        const slot = mediaSlots[index];
        await processDownload(
          {
            ...dependencies,
            downloadVideo: (id, dir) => dependencies.downloadVideo(id, dir, slot),
            downloadAudio: (id, dir) => dependencies.downloadAudio(id, dir, slot),
            fetchChapters: (id) => dependencies.fetchChapters(id, slot),
          },
          { type: job.type, youtubeId: data?.youtubeId },
        );
      }
      dependencies.complete(job.id);
    } catch (err) {
      const msg =
        job.type === 'fetch_metadata'
          ? 'metadata_failed'
          : err instanceof Error
            ? err.message
            : String(err);
      dependencies.fail(job.id, msg, resource);
      dependencies.error(`job ${job.id} (${job.type}) failed:`, msg);
    } finally {
      activeDownloads.delete(job.id);
    }
    return true;
  }

  function fill(group: JobGroup, once = false): Promise<boolean> | undefined {
    if (stopping() || !limits) return;
    const pool = active[group];
    const capacity = group === 'catalog' ? 1 : limits[`${group}_slots`];
    while (pool.size < capacity) {
      if (group !== 'thumbnail' && !dependencies.canStartYtdlp()) break;
      const job = consumers[group]();
      if (!job) break;
      let index = 0;
      while (pool.has(index)) index++;
      const work = processJob(job, index).finally(() => pool.delete(index));
      pool.set(index, work);
      if (once) return work;
      work
        .then(() => {
          fill(group);
        })
        .catch(dependencies.fatal);
    }
  }

  function refreshLimits() {
    try {
      limits = dependencies.readLimits();
    } catch {
      dependencies.error('worker settings unavailable');
    }
    // Also wakes calls queued during a tunnel outage.
    if (limits) dependencies.setYtdlpLimit(limits.ytdlp_limit);
  }

  function startJobDrains(): void {
    if (stopping()) return;
    refreshLimits();
    try {
      for (const group of groups) fill(group);
    } catch (error) {
      dependencies.fatal(error);
    }
  }

  return {
    startJobDrains,
    isDownloadActive,
    async runNextJob(group: JobGroup) {
      if (!limits && !stopping()) refreshLimits();
      return fill(group, true) ?? false;
    },
    activeJobs: () => groups.flatMap((group) => [...active[group].values()]),
  };
}
