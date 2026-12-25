import { escape as htmlEscape } from '../../engine/core.js';

export function channelHtml(channel, { labels, lang, source }) {
  const { name, title, checkedAt } = channel;
  const checking = !!channel.pending || !!channel.checking || channel.status === 'checking';
  const current = source ? source.channelId === channel.id : channel.current;
  const status = current ? labels.current : checking ? '' : labels[channel.status] || '';
  const checked = checkedAt == null ? '' : new Date(checkedAt).toLocaleString(lang);
  return `<li>
    <strong>${htmlEscape(name)}</strong>
    <span class="live-status" aria-busy="${checking}">${htmlEscape(status)}</span>
    ${channel.status === 'live' && !checking && !current ? `<button class="btn" type="button" data-action="switch" data-id="${htmlEscape(String(channel.id))}">${htmlEscape(labels.play)}</button>` : ''}
    <div class="live-title" title="${htmlEscape(title || '')}">${htmlEscape(title || '')}</div>
    <small>${checked ? `${htmlEscape(labels.checked)}: ${htmlEscape(checked)}` : ''}</small>
    <button class="btn" type="button" data-action="check" data-channel-id="${htmlEscape(String(channel.id))}" aria-label="${htmlEscape(`${labels.check}: ${name}`)}" ${checking ? 'disabled' : ''}>${htmlEscape(labels.check)}</button>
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
        <button class="btn" type="button" data-ref="fullscreen" data-action="fullscreen">${htmlEscape(labels.fullscreen)}</button>
      </div>
      <fieldset class="live-mode">
        <legend>${htmlEscape(labels.mode)}</legend>
        <label><input type="radio" name="live-mode" value="mp4" data-ref="mp4" checked> MP4</label>
        <label><input type="radio" name="live-mode" value="hls" data-ref="hls" disabled> HLS (Apple)</label>
      </fieldset>
      <small data-ref="noHls">${htmlEscape(labels.noHls)}</small>
    </div>
    <p role="alert" data-ref="switchError" hidden></p>
    <p role="alert" data-ref="checkError" hidden></p>
    <p role="alert" data-ref="error" ${failed ? '' : 'hidden'}>${htmlEscape(labels.failed)}</p>
    <p data-ref="empty" ${failed || channels.length ? 'hidden' : ''}>${htmlEscape(labels.empty)}</p>
    <ul data-ref="list">${channelsHtml(state)}</ul>
  </section>`;
}
