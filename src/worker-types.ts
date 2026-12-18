import type { DeletedFile } from './lib/disk.ts';
import type { Job, BackgroundJobType, MetadataResult } from './queue/types.ts';
import type { DownloadDependencies } from './downloader/processor.ts';
import type { insertVideos } from './lib/video-mutations.ts';
import type { VideoEntry } from './lib/video-queries.ts';
import type { MediaSlot } from './infrastructure/ytdlp-executor.ts';

export type WorkerLimits = { media_slots: number; thumbnail_slots: number; ytdlp_limit: number };

export type JobGroup = 'catalog' | 'media' | 'thumbnail';

export type ChannelDownloadSettings = {
  autoDownloadVideo: boolean;
  autoDownloadAudio: boolean;
};

export type RssChannel = ChannelDownloadSettings & {
  id: number;
  youtubeChannelId: string;
};

export interface WorkerRuntimeDependencies extends DownloadDependencies {
  readLimits(): WorkerLimits;
  setYtdlpLimit(limit: number): void;
  canStartYtdlp(): boolean;
  drainYtdlp(): void;
  downloadVideo(id: string, dir: string, slot?: MediaSlot): Promise<number>;
  downloadAudio(id: string, dir: string, slot?: MediaSlot): Promise<number>;
  fetchChapters(id: string, slot?: MediaSlot): ReturnType<DownloadDependencies['fetchChapters']>;
  crawlInitial: number;
  enqueue(type: BackgroundJobType, payload: Record<string, unknown>): void;
  fetchMeta(youtubeId: string): Promise<VideoEntry>;
  videoExists(youtubeId: string): boolean;
  completeMetadata(id: number, result: MetadataResult): void;
  createTake(group: JobGroup): () => Job | undefined;
  complete(id: number): void;
  fail(id: number, error: string, resource: unknown): void;
  resetStale(): void;
  crawlChannel(
    channelUrl: string,
    start: number,
    end: number,
  ): Promise<{ channelYoutubeId: string; entries: VideoEntry[] }>;
  fetchFeed(youtubeChannelId: string): Promise<VideoEntry[]>;
  fetchShortsFeed(youtubeChannelId: string): Promise<string[]>;
  shortsCleanerEnabled(): boolean;
  markShorts(channelId: number, ids: string[]): void;
  cancelPendingShorts(): void;
  prepareShortCleanup(): Set<string>;
  removeShortFiles(
    mediaDir: string,
    ids: Set<string>,
    stillEnabled: () => boolean,
    onError: (...args: unknown[]) => void,
    isDownloadActive: (youtubeId: string) => boolean,
  ): Promise<Set<string>>;
  finishShortCleanup(ids: Set<string>): void;
  checkDisk(
    onDeleted: (file: DeletedFile) => void,
    isDownloadActive: (youtubeId: string) => boolean,
  ): Promise<void>;
  purgeExpired(): void;
  insertVideos: typeof insertVideos;
  getChannelById(channelId: number): ChannelDownloadSettings | undefined;
  getRssChannels(): RssChannel[];
  updateChannelYoutubeId(channelId: number, youtubeChannelId: string): void;
  updateLastCrawled(channelId: number): void;
  setInterval(handler: () => void, timeout: number): unknown;
  clearInterval(id: unknown): void;
  sleep(ms: number): Promise<void>;
  log(...args: unknown[]): void;
  fatal(error: unknown): void;
}

export interface WorkerRuntime {
  start(): void;
  stop(signal: string): Promise<void>;
  runNextJob(group: JobGroup): Promise<boolean>;
  startRssPoll(): Promise<void> | undefined;
  startShortsPoll(): Promise<void> | undefined;
}
