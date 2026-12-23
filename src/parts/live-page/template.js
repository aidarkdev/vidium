import { escape as htmlEscape } from '../../engine/core.js';

export function channelHtml(channel, { labels, lang }) {
  const { name, title, current, status, checkedAt } = channel;
  const checked = checkedAt == null ? '' : new Date(checkedAt).toLocaleString(lang);
  return `<li>
    <strong>${htmlEscape(name)}</strong>
    <span class="live-status">${htmlEscape(labels[current ? 'current' : status])}</span>
    ${title ? `<div>${htmlEscape(title)}</div>` : ''}
    ${checked ? `<small>${htmlEscape(labels.checked)}: ${htmlEscape(checked)}</small>` : ''}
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
      <strong>${htmlEscape(labels.choose)}</strong>
      <small>${htmlEscape(labels.preview)}</small>
    </div>
    <p role="alert" data-ref="error" ${failed ? '' : 'hidden'}>${htmlEscape(labels.failed)}</p>
    <p data-ref="empty" ${failed || channels.length ? 'hidden' : ''}>${htmlEscape(labels.empty)}</p>
    <ul data-ref="list">${channelsHtml(state)}</ul>
  </section>`;
}
