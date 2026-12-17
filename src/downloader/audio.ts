import { refreshChapters, type ChapterDependencies } from './chapters.ts';
import { checkMediaFile } from './output.ts';

export interface AudioDependencies extends ChapterDependencies {
  mediaDir: string;
  downloadAudio(youtubeId: string, destDir: string): Promise<number>;
  remuxAudio(destination: string): Promise<void>;
  setAudioStatus(youtubeId: string, status: string): void;
  setDurationIfZero(youtubeId: string, duration: number): void;
}

export async function runAudioDownload(dependencies: AudioDependencies, youtubeId: string) {
  const directory = `${dependencies.mediaDir}/audio`;
  const destination = `${directory}/${youtubeId}.m4a`;
  dependencies.setAudioStatus(youtubeId, 'downloading');
  try {
    const duration = await dependencies.downloadAudio(youtubeId, directory);
    checkMediaFile(destination);
    await dependencies.remuxAudio(destination);
    checkMediaFile(destination);
    dependencies.setAudioStatus(youtubeId, 'ready');
    if (duration > 0) dependencies.setDurationIfZero(youtubeId, duration);
  } catch (err) {
    dependencies.setAudioStatus(youtubeId, 'none');
    throw err;
  }
  await refreshChapters(dependencies, youtubeId);
}
