import { runMetadata } from '../catalog/add-video.ts';
import { runChannelCrawl } from '../catalog/crawler.ts';
import { processDownload } from '../downloader/processor.ts';
import type { JobGroup, WorkerRuntimeDependencies } from '../worker-types.ts';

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
  const active = new Map<JobGroup, Promise<boolean>>();
  // Media and thumbnail jobs can protect the same ID independently.
  const activeDownloads = new Map<number, string>();

  function isDownloadActive(youtubeId: string): boolean {
    for (const id of activeDownloads.values()) {
      if (id === youtubeId) return true;
    }
    return false;
  }

  async function processNext(group: JobGroup): Promise<boolean> {
    if (stopping()) return false;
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
        if ('resource' in job && data?.youtubeId !== job.resource)
          throw new Error('invalid video ID');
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
      if (once || stopping()) break;
    }
    return processed;
  }

  function startGroup(group: JobGroup, once: boolean): Promise<boolean> {
    if (stopping() || active.has(group)) return Promise.resolve(false);
    const work = drain(group, once).finally(() => active.delete(group));
    active.set(group, work);
    return work;
  }

  function startJobDrains(): void {
    for (const group of groups) {
      startGroup(group, false).catch((err) => dependencies.fatal(err));
    }
  }

  return {
    startJobDrains,
    isDownloadActive,
    runNextJob: (group: JobGroup) => startGroup(group, true),
    activeJobs: () => active.values(),
  };
}
