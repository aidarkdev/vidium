import { unlinkSync } from 'node:fs';
import { config } from '../config.ts';
import { db, immediate } from '../lib/db.ts';
import { isValidVideoId } from '../lib/validation.ts';
import { deleteVideoByYoutubeId, setMediaStatusesNone } from '../catalog/video-mutations.ts';
import { getVideoByYoutubeId } from '../catalog/video.ts';
import { mediaPath } from '../storage/paths.ts';
import { activeJobSql, getJobAdminById } from './repository.ts';
import { groups, jobYoutubeId } from './schema.ts';

const resettable = new Set(['queued', 'downloading', 'expired']);
const activeJob = db.prepare(activeJobSql);
const removeJob = db.prepare(`DELETE FROM jobs WHERE id = ? AND status != 'processing'`);
const processing = `SELECT 1 FROM jobs WHERE status = 'processing' AND ${jobYoutubeId} = ?`;
const processingAny = db.prepare(processing);
const processingMedia = db.prepare(`${processing} AND ${groups.media}`);
const removeRelated = `DELETE FROM jobs WHERE status != 'processing' AND ${jobYoutubeId} = ?`;
const removeAllJobs = db.prepare(removeRelated);
const removeMediaJobs = db.prepare(`${removeRelated} AND ${groups.media}`);
const mediaStatus = db.prepare(
  'SELECT video_status, audio_status FROM videos WHERE youtube_id = ?',
);

export function deleteJobById(jobId: number) {
  return immediate(() => {
    const job = getJobAdminById(jobId);
    if (job?.status === 'processing') return 'processing';
    if (!job || !removeJob.run(jobId).changes) return { deleted: false, resetStatus: null };

    const { type, youtubeId } = job;
    if (
      job.status !== 'done' &&
      (type === 'download_video' || type === 'download_audio') &&
      youtubeId &&
      !activeJob.get(type, youtubeId)
    ) {
      const video = getVideoByYoutubeId(youtubeId);
      const isVideo = type === 'download_video';
      if (video && resettable.has(isVideo ? video.videoStatus : video.audioStatus)) {
        setMediaStatusesNone(youtubeId, { video: isVideo, audio: !isVideo });
        return {
          deleted: true,
          resetStatus: { youtubeId, statusType: isVideo ? 'video' : 'audio' },
        };
      }
    }
    return { deleted: true, resetStatus: null };
  });
}

export function resetMedia(youtubeId: string) {
  return immediate(() => {
    if (processingMedia.get(youtubeId)) return 'processing';
    const video = getVideoByYoutubeId(youtubeId);
    if (!video) return 'not_found';
    const resetVideo = resettable.has(video.videoStatus);
    const resetAudio = resettable.has(video.audioStatus);
    const jobsRemoved = removeMediaJobs.run(youtubeId).changes;
    setMediaStatusesNone(youtubeId, { video: resetVideo, audio: resetAudio });
    return { jobsRemoved, resetStatus: { youtubeId, resetVideo, resetAudio } };
  });
}

function unlinkIfExists(path: string): boolean {
  try {
    unlinkSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export function deleteMedia(youtubeId: string, scope: 'files' | 'video') {
  if (!isValidVideoId(youtubeId)) throw new Error('invalid video ID');
  const videoPath = mediaPath(config.MEDIA_DIR, 'video', youtubeId);
  const audioPath = mediaPath(config.MEDIA_DIR, 'audio', youtubeId);
  return immediate(() => {
    const busy = scope === 'video' ? processingAny : processingMedia;
    if (busy.get(youtubeId)) return 'processing';

    // Hold the writer lock across just two local unlinks so a pending job cannot
    // start between the conflict check and file removal. Never await here.
    const status = mediaStatus.get(youtubeId);
    let videoDeleted: boolean;
    let audioDeleted: boolean;
    let resetVideo = false;
    try {
      videoDeleted = unlinkIfExists(videoPath);
      resetVideo = videoDeleted || status?.video_status === 'ready';
      audioDeleted = unlinkIfExists(audioPath);
    } catch {
      // Only reconcile the first file if its absence was confirmed before the error.
      if (resetVideo && !activeJob.get('download_video', youtubeId)) {
        setMediaStatusesNone(youtubeId, { video: true, audio: false });
      }
      return 'file_error';
    }
    if (scope === 'video') {
      const jobsRemoved = removeAllJobs.run(youtubeId).changes;
      const videoRemoved = deleteVideoByYoutubeId(youtubeId);
      return { videoDeleted, audioDeleted, videoRemoved, jobsRemoved };
    }
    setMediaStatusesNone(youtubeId, {
      video: resetVideo && !activeJob.get('download_video', youtubeId),
      audio:
        (audioDeleted || status?.audio_status === 'ready') &&
        !activeJob.get('download_audio', youtubeId),
    });
    return { videoDeleted, audioDeleted };
  });
}
