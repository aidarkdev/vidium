export type MediaStatus = 'none' | 'queued' | 'downloading' | 'ready' | 'expired';

export interface VideoChapter {
  title: string;
  start: number;
  end: number;
}

export interface VideoEntry {
  youtubeId: string;
  title: string;
  date: string;
  duration?: number;
}
