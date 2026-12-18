import { isValidVideoId } from '../lib/validation.ts';
import type { Job, JobGroup, WorkerLimits } from './types.ts';

export interface ConsumerDependencies {
  createTake(group: JobGroup): () => Job | undefined;
  readLimits(): WorkerLimits;
  setYtdlpLimit(limit: number): void;
  canStartYtdlp(): boolean;
  error(...args: unknown[]): void;
  fatal(error: unknown): void;
}

export function createConsumers(
  dependencies: ConsumerDependencies,
  stopping: () => boolean,
  execute: (job: Job, index: number) => Promise<void>,
) {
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

  async function run(job: Job, index: number): Promise<boolean> {
    if (isValidVideoId(job.resource)) activeDownloads.set(job.id, job.resource);
    try {
      await execute(job, index);
      return true;
    } finally {
      activeDownloads.delete(job.id);
    }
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
      const work = run(job, index).finally(() => pool.delete(index));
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
