import { fetchMeta } from '../infrastructure/ytdlp.ts';
import { MANUAL_CHANNEL_ID } from '../lib/channel.ts';
import { enqueue } from '../queue/repository.ts';
import {
  insertVideos,
  setAudioStatus,
  setVideoStatus,
  videoExists,
} from '../lib/video-mutations.ts';
import { ingestVideos } from './ingestion.ts';

export async function addVideo(youtubeId: string): Promise<'added' | 'exists' | 'metadata_failed'> {
  if (videoExists(youtubeId)) return 'exists';

  const meta = await fetchMeta(youtubeId).catch(() => null);
  if (!meta) return 'metadata_failed';

  const inserted = ingestVideos(
    { insertVideos, enqueue, setVideoStatus, setAudioStatus },
    [{ ...meta, youtubeId }],
    { type: 'manual', channelId: MANUAL_CHANNEL_ID },
  );
  return inserted.length ? 'added' : 'exists';
}
