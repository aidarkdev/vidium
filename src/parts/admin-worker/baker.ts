import { t } from '../../pages/lang.ts';
import { defaultLimits, workerStatus } from '../../queue/limits.ts';

export function bakeAdminWorker(lang: string) {
  return {
    id: 'admin-worker',
    state: {
      title: t(lang, 'admin.worker'),
      contentsLink: t(lang, 'admin.back_to_contents'),
      saveLabel: t(lang, 'admin.action.save'),
      errorLabel: t(lang, 'admin.error.action_failed'),
      errorMessage: '',
      workerStatus: workerStatus(),
      defaultLimits,
      workerBusy: false,
      workerLabels: {
        media: t(lang, 'admin.worker.media'),
        thumbnail: t(lang, 'admin.worker.thumbnail'),
        catalog: t(lang, 'admin.worker.catalog'),
        saved: t(lang, 'admin.worker.saved'),
        processing: t(lang, 'admin.worker.processing'),
        paused: t(lang, 'admin.worker.paused'),
        reset: t(lang, 'admin.worker.reset'),
        refresh: t(lang, 'admin.worker.refresh'),
        hint: t(lang, 'admin.worker.hint'),
      },
    },
  };
}
