export type JobType =
  | 'download_video'
  | 'download_audio'
  | 'download_thumbnail'
  | 'crawl_channel'
  | 'fetch_metadata';

export type BackgroundJobType = Exclude<JobType, 'fetch_metadata'>;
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
