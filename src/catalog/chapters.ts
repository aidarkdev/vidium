import type { VideoChapter } from './video-types.ts';

export function normalizeChapters(chapters: unknown): VideoChapter[] {
  if (!Array.isArray(chapters)) return [];

  return chapters
    .map((chapter) => {
      if (!chapter || typeof chapter !== 'object') return null;
      const row = chapter as { title?: unknown; start?: unknown; end?: unknown };
      const title = typeof row.title === 'string' ? row.title.trim() : '';
      const start = typeof row.start === 'number' ? row.start : Number(row.start);
      const end = typeof row.end === 'number' ? row.end : Number(row.end);
      if (!title || !Number.isFinite(start) || !Number.isFinite(end) || end <= start || start < 0) {
        return null;
      }
      return {
        title,
        start: Math.floor(start),
        end: Math.floor(end),
      };
    })
    .filter((chapter): chapter is VideoChapter => chapter !== null);
}
