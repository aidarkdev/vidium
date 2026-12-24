import { escape as htmlEscape } from '../../engine/core.js';

export function channelHtml(channel, { labels, lang, source }) {
  const { name, title, checkedAt } = channel;
  const checking = channel.pending || channel.checking || channel.status === 'checking';
  const status = channel.status === 'checking' ? 'unknown' : channel.status;
  const current = source ? source.channelId === channel.id : channel.current;
  const checked = checkedAt == null ? '' : new Date(checkedAt).toLocaleString(lang);
  return `<li>
    <strong>${htmlEscape(name)}</strong>
    <span class="live-status" aria-busy="${checking}">${htmlEscape(labels[current ? 'current' : channel.pending ? 'checking' : status])}</span>
    ${status === 'live' && !current ? `<button class="btn" type="button" data-action="switch" data-id="${htmlEscape(String(channel.id))}" ${checking ? 'disabled' : ''}>${htmlEscape(labels.play)}</button>` : ''}
    ${title ? `<div>${htmlEscape(title)}</div>` : ''}
    ${checked && !channel.pending ? `<small>${htmlEscape(labels.checked)}: ${htmlEscape(checked)}</small>` : ''}
  </li>`;
}

export function channelsHtml(state) {
  return state.channels.map((channel) => channelHtml(channel, state)).join('');
}

export default function template(state) {
  const { labels, failed, channels } = state;
  return `<section class="live-page">
    <h1>${htmlEscape(labels.title)}</h1>
    <div class="live-player" data-ref="player">
      <video data-ref="video" playsinline disablepictureinpicture></video>
      <strong data-ref="program"></strong>
      <div><span data-ref="indicator" role="status">${htmlEscape(labels.choose)}</span> <span data-ref="quality"></span></div>
      <div class="live-controls">
        <button class="btn" type="button" data-ref="toggle" data-action="toggle" disabled>${htmlEscape(labels.play)}</button>
        <label>${htmlEscape(labels.volume)}
          <input type="range" min="0" max="1" step="0.01" value="1" data-action="volume">
        </label>
        <button class="btn" type="button" data-ref="fullscreen" data-action="fullscreen">${htmlEscape(labels.fullscreen)}</button>
      </div>
      <fieldset class="live-mode">
        <legend>${htmlEscape(labels.mode)}</legend>
        <label><input type="radio" name="live-mode" value="mp4" data-ref="mp4" checked> MP4</label>
        <label><input type="radio" name="live-mode" value="hls" data-ref="hls" disabled> HLS (Apple)</label>
        <small data-ref="noHls">${htmlEscape(labels.noHls)}</small>
      </fieldset>
    </div>
    <p role="alert" data-ref="switchError" hidden></p>
    <p role="alert" data-ref="error" ${failed ? '' : 'hidden'}>${htmlEscape(labels.failed)}</p>
    <p data-ref="empty" ${failed || channels.length ? 'hidden' : ''}>${htmlEscape(labels.empty)}</p>
    <ul data-ref="list">${channelsHtml(state)}</ul>
  </section>`;
}
