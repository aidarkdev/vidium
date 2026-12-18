import { runMetadata, type MetadataDependencies } from '../catalog/add-video.ts';
import { runChannelCrawl, type CrawlerDependencies } from '../catalog/crawler.ts';
import { processDownload, type DownloadDependencies } from '../downloader/processor.ts';
import { isValidVideoId } from '../lib/validation.ts';
import type { Job } from './types.ts';

export interface DispatcherDependencies extends MetadataDependencies, CrawlerDependencies {
  complete(id: number): void;
  fail(id: number, error: string, resource: unknown): void;
  error(...args: unknown[]): void;
}

function parseJobPayload(payload: string) {
  try {
    return JSON.parse(payload);
  } catch {
    // JSON.parse errors can include fragments of the input.
    throw new Error('invalid job JSON');
  }
}

export function createDispatcher(
  dependencies: DispatcherDependencies,
  downloads: (index: number) => DownloadDependencies,
) {
  return async (job: Job, index: number): Promise<void> => {
    let resource: string | undefined;
    try {
      const data = parseJobPayload(job.payload);
      if (job.type === 'fetch_metadata') {
        // Catalog registration commits the result and completion together.
        await runMetadata(dependencies, job.id, data?.youtubeId);
        return;
      }
      if (job.type === 'crawl_channel') {
        if (
          !Number.isSafeInteger(data?.channelId) ||
          data.channelId < 1 ||
          typeof data.url !== 'string' ||
          !data.url.trim()
        )
          throw new Error('invalid crawl payload');
        await runChannelCrawl(dependencies, data);
      } else {
        if (!isValidVideoId(job.resource) || data?.youtubeId !== job.resource)
          throw new Error('invalid video ID');
        resource = job.resource;
        await processDownload(downloads(index), { type: job.type, youtubeId: resource });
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
    }
  };
}
