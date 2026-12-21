import { escape as htmlEscape } from '../../engine/core.js';

function formatDate(iso) {
  if (!iso || iso.length < 10) return htmlEscape(iso);
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${d}-${m}-${y}`;
}

function formatDuration(seconds) {
  const n = Number(seconds || 0);
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  const s = n % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}`;
}

function actionButton(id, type, status, strings) {
  if (status === 'ready') {
    const href = type === 'video' ? `/v/${htmlEscape(id)}` : `/a/${htmlEscape(id)}`;
    const label = type === 'video' ? strings.watch : strings.listen;
    return `<a class="btn btn-${type}" href="${href}">${htmlEscape(label)}</a>`;
  }

  if (status === 'downloading') {
    return `<span
      class="btn btn-${type} btn-pending"
      data-id="${htmlEscape(id)}"
      data-type="${type}"
    >${htmlEscape(strings.downloading)}</span>`;
  }

  if (status === 'queued') {
    const hint = htmlEscape(type === 'video' ? strings.promoteVideo : strings.promoteAudio);
    return `<button type="button"
      class="btn btn-${type} btn-queued"
      data-action="download"
      data-id="${htmlEscape(id)}"
      data-type="${type}"
      title="${hint}"
      aria-label="${htmlEscape(strings.queued)}: ${hint}"
    >${htmlEscape(strings.queued)} ↑</button>`;
  }

  const label = type === 'video' ? strings.downloadVideo : strings.downloadAudio;
  return `<button
    class="btn btn-${type}"
    data-action="download"
    data-id="${htmlEscape(id)}"
    data-type="${type}"
  >${htmlEscape(label)}</button>`;
}

function channelHtml(card) {
  if (!card.channelName) return '';
  if (!card.channelId) return `<div class="card-channel">${htmlEscape(card.channelName)}</div>`;

  return `<a class="card-channel" href="/channel/${htmlEscape(String(card.channelId))}">${htmlEscape(card.channelName)}</a>`;
}

function durationHtml(card) {
  if (!card.duration) return '';
  return `<span class="card-duration">${formatDuration(card.duration)}</span>`;
}

export function cardHtml(card, strings) {
  return `<article class="card" data-id="${htmlEscape(card.uid)}">
    <img
      class="card-thumb"
      src="/t/${htmlEscape(card.uid)}"
      alt="${htmlEscape(card.title)}"
      loading="lazy"
    >
    <div class="card-body">
      <h2 class="card-title">
        ${channelHtml(card)}
        <div class="card-title-text">${htmlEscape(card.title)}</div>
      </h2>
      <div class="card-meta">
        <span class="card-date">${formatDate(card.date)}</span>
        ${durationHtml(card)}
      </div>
      <div class="card-actions">
        ${actionButton(card.uid, 'video', card.videoStatus, strings)}
        ${actionButton(card.uid, 'audio', card.audioStatus, strings)}
      </div>
    </div>
  </article>`;
}

export function cardsHtml(state) {
  return state.cards.map((card) => cardHtml(card, state.strings)).join('');
}

function statusHtml(state) {
  const first = state.total === 0 ? 0 : (state.page - 1) * state.pageSize + 1;
  const last = Math.min(state.total, state.page * state.pageSize);
  return htmlEscape(
    state.strings.pageStatus
      .replace('{first}', String(first))
      .replace('{last}', String(last))
      .replace('{total}', String(state.total)),
  );
}

function pageButton(page, state) {
  return `<button
    type="button"
    class="feed-pager-page${page === state.page ? ' active' : ''}"
    data-action="page"
    data-page="${page}"
    ${page === state.page || state.loading ? 'disabled' : ''}
  >${page}</button>`;
}

function pageNumbers(state) {
  const start = Math.max(1, state.page - 2);
  const end = Math.min(state.pageCount, start + 4);
  const pages = [];
  for (let page = Math.max(1, end - 4); page <= end; page += 1) {
    pages.push(pageButton(page, state));
  }
  return pages.join('');
}

export function pagerHtml(state) {
  const prevPage = Math.max(1, state.page - 1);
  const nextPage = Math.min(state.pageCount, state.page + 1);

  return `<nav class="feed-pager-controls" data-ref="pager" aria-label="${htmlEscape(state.strings.pagination)}">
    <div class="feed-pager-status" data-ref="status">${statusHtml(state)}</div>
    <div class="feed-pager-buttons">
      <button
        type="button"
        class="feed-pager-nav"
        data-action="page"
        data-page="${prevPage}"
        aria-label="${htmlEscape(state.strings.previous)}"
        title="${htmlEscape(state.strings.previous)}"
        ${state.page <= 1 || state.loading ? 'disabled' : ''}
      >&lt;</button>
      ${pageNumbers(state)}
      <button
        type="button"
        class="feed-pager-nav"
        data-action="page"
        data-page="${nextPage}"
        aria-label="${htmlEscape(state.strings.next)}"
        title="${htmlEscape(state.strings.next)}"
        ${state.page >= state.pageCount || state.loading ? 'disabled' : ''}
      >&gt;</button>
    </div>
    <div class="feed-pager-message" data-ref="message">${htmlEscape(state.error || '')}</div>
  </nav>`;
}

export default function template(state) {
  return `<section class="feed-card-pager">
    ${pagerHtml(state)}
    <div class="cards" data-ref="cards">${cardsHtml(state)}</div>
  </section>`;
}
