export type WorkerLimits = { media_slots: number; thumbnail_slots: number; ytdlp_limit: number };
export const jobGroups = ['catalog', 'media', 'thumbnail'] as const;
export type JobGroup = (typeof jobGroups)[number];

export type DownloadType = 'download_video' | 'download_audio' | 'download_thumbnail';
export type VideoPayload = { youtubeId: string };
export type CrawlPayload = { channelId: number; url: string };

export type EnqueueArgs =
  | [type: DownloadType, payload: VideoPayload]
  | [type: 'crawl_channel', payload: CrawlPayload];

export type JobArgs = EnqueueArgs | [type: 'fetch_metadata', payload: VideoPayload];
export type JobType = JobArgs[0];

export type MetadataResult = 'added' | 'exists';

export interface Job {
  resource?: unknown;
  id: number;
  type: JobType;
  payload: string;
}

export interface JobAdminRow {
  id: number;
  type: JobType;
  status: 'pending' | 'processing' | 'done' | 'failed';
  attempts: number;
  youtubeId: string;
  error: string;
  createdAt: string;
}
