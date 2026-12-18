import type { VideoChapter } from '../catalog/video-types.ts';

export interface ChapterDependencies {
  fetchChapters(youtubeId: string): Promise<VideoChapter[]>;
  setVideoChapters(youtubeId: string, chapters: VideoChapter[]): void | Promise<void>;
  error(...args: unknown[]): void;
}

export async function refreshChapters(dependencies: ChapterDependencies, youtubeId: string) {
  let operation = 'fetch';
  try {
    const chapters = await dependencies.fetchChapters(youtubeId);
    operation = 'save';
    await dependencies.setVideoChapters(youtubeId, chapters);
  } catch {
    dependencies.error(`chapter ${operation} failed for ${youtubeId}`);
  }
}
