import { escape as htmlEscape } from '../../engine/core.js';

export function workerSummary({ workerLabels: l, workerStatus: { limits, processing } }) {
  const slots = (n) => (n === 0 ? `0 (${l.paused})` : n);
  return `${l.saved}: ${l.media} ${slots(limits.media_slots)} · ${l.thumbnail} ${slots(limits.thumbnail_slots)} · yt-dlp ${limits.ytdlp_limit}
${l.processing}: ${l.catalog} ${processing.catalog} · ${l.media} ${processing.media} · ${l.thumbnail} ${processing.thumbnail}`;
}

export default function workerControls(state) {
  const labels = state.workerLabels;
  function field(key, label, min) {
    const options = [min, min + 1, min + 2, min + 3].map(
      (n) =>
        `<option value="${n}" ${state.workerStatus.limits[key] === n ? 'selected' : ''}>${n || `0 (${htmlEscape(labels.paused)})`}</option>`,
    );
    return `<label>${htmlEscape(label)} <select data-ref="${key}">${options.join('')}</select></label>`;
  }
  return `<section id="admin-worker" class="admin-section">
    <h2>${htmlEscape(state.title)} <a class="admin-back-link" href="#admin-contents">${htmlEscape(state.contentsLink)}</a></h2>
    <p>${htmlEscape(labels.hint)}</p>
    <fieldset class="admin-system-status-line admin-worker-fields" data-ref="workerFields">
      ${field('media_slots', labels.media, 0)}
      ${field('thumbnail_slots', labels.thumbnail, 0)}
      ${field('ytdlp_limit', 'yt-dlp', 1)}
      <button type="button" data-action="worker-save">${htmlEscape(state.saveLabel)}</button>
      <button type="button" data-action="worker-reset">${htmlEscape(labels.reset)}</button>
      <button type="button" data-action="worker-refresh">${htmlEscape(labels.refresh)}</button>
    </fieldset>
    <div class="admin-status-error" role="alert" data-ref="workerError">${htmlEscape(state.errorMessage)}</div>
    <p class="admin-worker-summary" data-ref="workerSummary" aria-live="polite">${htmlEscape(workerSummary(state))}</p>
  </section>`;
}
