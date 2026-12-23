import { isValidVideoId } from '../lib/validation.ts';
import { jobGroups, type Job, type JobGroup, type WorkerLimits } from './types.ts';

export interface ConsumerDependencies {
  createTake(group: JobGroup): () => Job | undefined;
  readLimits(): WorkerLimits;
  setYtdlpLimit(limit: number): void;
  canStartYtdlp(): boolean;
  startLiveCheck(): Promise<boolean> | undefined;
  error(...args: unknown[]): void;
  fatal(error: unknown): void;
}

export function createConsumers(
  dependencies: ConsumerDependencies,
  stopping: () => boolean,
  execute: (job: Job, index: number) => Promise<void>,
) {
  const consumers = jobGroups.map((group) => ({
    group,
    take: dependencies.createTake(group),
    pool: new Map<number, Promise<boolean>>(),
  }));
  let limits: WorkerLimits | undefined;
  let preferLive = false;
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

  function fill(consumer: (typeof consumers)[number], once = false): Promise<boolean> | undefined {
    if (stopping() || !limits) return;
    const { group, pool, take } = consumer;
    const capacity = group === 'catalog' ? 1 : limits[`${group}_slots`];
    while (pool.size < capacity) {
      if (group !== 'thumbnail' && !dependencies.canStartYtdlp()) break;
      const discover = group === 'catalog' && !once;
      // Give a waiting catalog job the next turn after each channel check.
      let check = discover && preferLive ? dependencies.startLiveCheck() : undefined;
      const job = check ? undefined : take();
      if (!job && discover && !preferLive) check = dependencies.startLiveCheck();
      let index = 0;
      while (pool.has(index)) index++;
      const task = job ? run(job, index) : check;
      if (!task) break;
      if (discover) preferLive = !!job;
      const work = task.finally(() => pool.delete(index));
      pool.set(index, work);
      if (once) return work;
      work
        .then(() => {
          fill(consumer);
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
      for (const consumer of consumers) fill(consumer);
    } catch (error) {
      dependencies.fatal(error);
    }
  }

  return {
    startJobDrains,
    isDownloadActive,
    async runNextJob(group: JobGroup) {
      if (!limits && !stopping()) refreshLimits();
      const consumer = consumers.find((entry) => entry.group === group);
      return (consumer && fill(consumer, true)) ?? false;
    },
    activeJobs: () => consumers.flatMap(({ pool }) => [...pool.values()]),
  };
}
