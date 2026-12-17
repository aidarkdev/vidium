import type { DeletedFile } from './lib/disk.ts';
import type { JobType } from './lib/queue.ts';
import type { insertVideos } from './lib/video-mutations.ts';
import type { VideoChapter, VideoEntry } from './lib/video-queries.ts';

export type WorkerJob = {
  id: number;
  type: string;
  payload: string;
};

export type ChannelDownloadSettings = {
  autoDownloadVideo: boolean;
  autoDownloadAudio: boolean;
};

export type RssChannel = ChannelDownloadSettings & {
  id: number;
  youtubeChannelId: string;
};

export interface WorkerRuntimeDependencies {
  mediaDir: string;
  crawlInitial: number;
  enqueue(type: JobType, payload: Record<string, unknown>): void;
  take(): WorkerJob | undefined;
  complete(id: number): void;
  fail(id: number, error: string): void;
  resetStale(): void;
  downloadVideo(youtubeId: string, destDir: string): Promise<number>;
  downloadAudio(youtubeId: string, destDir: string): Promise<number>;
  downloadThumb(youtubeId: string, destDir: string): Promise<void>;
  crawlChannel(
    channelUrl: string,
    start: number,
    end: number,
  ): Promise<{ channelYoutubeId: string; entries: VideoEntry[] }>;
  fetchChapters(youtubeId: string): Promise<VideoChapter[]>;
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
  ): Promise<Set<string>>;
  finishShortCleanup(ids: Set<string>): void;
  existsSync(path: string): boolean;
  checkDisk(onDeleted: (file: DeletedFile) => void): Promise<void>;
  purgeExpired(): void;
  setVideoStatus(youtubeId: string, status: string): void;
  setAudioStatus(youtubeId: string, status: string): void;
  setDurationIfZero(youtubeId: string, duration: number): void;
  insertVideos: typeof insertVideos;
  setVideoChapters(youtubeId: string, chapters: VideoChapter[]): void;
  getChannelById(channelId: number): ChannelDownloadSettings | undefined;
  getRssChannels(): RssChannel[];
  updateChannelYoutubeId(channelId: number, youtubeChannelId: string): void;
  updateLastCrawled(channelId: number): void;
  setInterval(handler: () => void, timeout: number): unknown;
  clearInterval(id: unknown): void;
  sleep(ms: number): Promise<void>;
  log(...args: unknown[]): void;
  error(...args: unknown[]): void;
  fatal(error: unknown): void;
}

export interface WorkerRuntime {
  start(): void;
  stop(signal: string): Promise<void>;
  runNextJob(): Promise<boolean>;
  startRssPoll(): Promise<void> | undefined;
  startShortsPoll(): Promise<void> | undefined;
}
