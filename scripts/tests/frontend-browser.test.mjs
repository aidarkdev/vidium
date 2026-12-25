import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { t as translate } from '../../src/pages/lang.ts';
import {
  createFrontendBrowserHarness,
  destroyPart,
  mountRealPart,
  partState,
  preparePage,
} from './frontend-browser-test-helpers.mjs';
import {
  adminState,
  adminWorkerState,
  card,
  feedPagerState,
  feedPageState,
  mediaQueueState,
  navState,
  playerState,
  UID_ONE,
  UID_TWO,
} from './frontend-browser-test-states.mjs';
import { createHttpHarness } from './http-test-helpers.mjs';

let harness;

before(async () => {
  harness = await createFrontendBrowserHarness();
});

after(async () => {
  await harness?.close();
});

function browserTest(name, callback) {
  test(name, async (t) => {
    const page = await harness.newPage();
    t.after(() => page.close());
    await callback(page, t);
  });
}

async function mountCustomPart(page, { id, state = {}, params = {}, source }) {
  await preparePage(page, { [id]: state });
  return page.evaluate(
    async ({ instanceId, mountParams, moduleSource }) => {
      const anchor = document.createElement('script');
      anchor.setAttribute('mount-dot', `mount-dot-${instanceId}`);
      document.body.append(anchor);
      const engine = await import('/engine/core.js');
      const partModule = Function(`"use strict"; return (${moduleSource});`)();
      const instance = engine.mount(partModule, { id: instanceId, ...mountParams });
      window.__VIDIUM_TEST__ = { engine, instance, partModule };
      return { html: instance.root.outerHTML, state: instance.state };
    },
    { instanceId: id, mountParams: params, moduleSource: source },
  );
}

async function mountAdmin(page, state = adminState()) {
  await preparePage(page, { 'admin-page': state, 'admin-worker': adminWorkerState() });
  await mountRealPart(page, { partName: 'admin-page', id: 'admin-page' });
}

function liveLabels(lang) {
  const keys = `title choose play stop fullscreen exit unknown check checkFailed checkLimited
    error current checked failed empty blocked stopped starting playing waiting
    reconnecting ended interrupted unavailable limited switchFailed retryChannel mode noHls hlsFailed`;
  return Object.fromEntries(keys.split(/\s+/).map((key) => [key, translate(lang, `live.${key}`)]));
}

for (const lang of ['en', 'ru']) {
  browserTest(
    `live catalog refreshes only while visible and preserves player (${lang})`,
    async (page) => {
      const id = 'live-page';
      const labels = liveLabels(lang);
      const channels = ['unknown', 'checking', 'offline', 'error', 'live'].map((status, i) => ({
        id: i + 2,
        name: `<b>${i}</b>`,
        status,
        title: null,
        current: 0,
        checkedAt: null,
      }));
      const state = { lang, labels, channels, failed: false, patchChannelStatusUpdates: [] };
      await page.clock.install();
      await page.evaluate((channels) => {
        window.rows = channels;
        window.calls = [];
        window.visibility = (hidden) => {
          Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
          document.dispatchEvent(new Event('visibilitychange'));
        };
        window.visibility(true);
        window.fetch = async (url, options) => {
          if (url.endsWith('/status')) {
            return Response.json({ ok: true, generation: 1, status: 'idle', channelId: null });
          }
          window.calls.push([url, options.method, options.body]);
          if (window.pending) {
            options.signal.addEventListener('abort', () => window.aborts++);
            return new Promise(() => {});
          }
          if (!window.rows && url.endsWith('/channels')) return new Response(null, { status: 503 });
          return Response.json({ ok: true, channels: window.rows });
        };
      }, channels);
      const mount = () => mountRealPart(page, { partName: id, id, state });
      const calls = () => page.evaluate(() => window.calls.length);
      await mount();
      await page.clock.fastForward(30000);
      assert.equal(await calls(), 0);
      assert.deepEqual(await page.locator('.live-status').allTextContents(), [
        labels.unknown,
        '',
        '',
        labels.error,
        '',
      ]);
      assert.equal(await page.locator('.live-page b').count(), 0);
      assert.equal(await page.locator('[data-action="switch"]').textContent(), labels.play);
      assert.ok(await page.locator('[data-action="toggle"]').isDisabled());
      await page.evaluate(() => {
        window.player = document.querySelector('.live-player');
        window.first = document.querySelector('.live-page li');
        Object.assign(window.rows[1], {
          status: 'live',
          title: '<i>News</i>',
          checkedAt: 100000,
        });
        window.visibility(false);
      });
      await page.getByText('<i>News</i>').waitFor();
      assert.equal((await partState(page, id)).channels[1].status, 'live');
      assert.ok(await page.evaluate(() => window.first.isConnected));
      assert.equal(await page.locator('.live-page li i').count(), 0);
      assert.ok(
        (await page.locator('.live-page li small').nth(1).textContent()).includes(labels.checked),
      );
      assert.deepEqual(await page.evaluate(() => window.calls[0]), [
        '/api/live/heartbeat',
        'POST',
        '{"page":true,"playing":false}',
      ]);
      await page.evaluate(() => window.rows.pop());
      await page.clock.fastForward(15000);
      assert.equal(await page.locator('.live-page li').count(), 4);
      await page.evaluate(() => {
        window.rows = null;
      });
      await page.clock.fastForward(15000);
      await page.getByText(labels.failed).waitFor();
      assert.equal(await page.locator('.live-page li').count(), 4);
      await page.evaluate(() => {
        window.rows = [];
        window.visibility(true);
      });
      await page.clock.fastForward(30000);
      assert.equal(await calls(), 6);
      await page.evaluate(() => window.visibility(false));
      await page.getByText(labels.empty).waitFor();
      assert.ok(await page.getByText(labels.failed).isHidden());
      assert.ok(await page.evaluate(() => window.player.isConnected));
      await page.evaluate(() => {
        window.aborts = 0;
        window.pending = true;
      });
      await page.clock.fastForward(15000);
      await destroyPart(page, id);
      assert.equal(await page.evaluate(() => window.aborts), 2);
      await mount();
      await page.evaluate(() => {
        window.visibility(true);
        window.visibility(false);
      });
      await page.clock.fastForward(15000);
      assert.equal(await calls(), 16);
      await destroyPart(page, id);
      await page.clock.fastForward(30000);
      assert.equal(await calls(), 16);
    },
  );
}

browserTest(
  'live starts discovery on entry and polls pending results without extra heartbeats',
  async (page) => {
    const id = 'live-page';
    const labels = liveLabels('ru');
    const channels = [{ id: 2, name: 'Канал', status: 'live', checkedAt: 100000, pending: true }];
    await page.clock.install();
    await page.evaluate((channels) => {
      window.rows = channels;
      window.calls = [];
      window.fetch = async (url, options) => {
        window.calls.push([url, options.body]);
        return {
          ok: true,
          json: async () => ({
            ok: true,
            channels: structuredClone(window.rows),
            status: 'idle',
            generation: 0,
          }),
        };
      };
    }, channels);
    await mountRealPart(page, { id, partName: id, state: { channels, labels } });
    const row = page.locator('.live-page li');
    const spinner = row.locator('[aria-busy="true"]');
    assert.equal(await spinner.textContent(), '');
    assert.equal(await row.locator('[data-action="switch"]').count(), 0);
    assert.ok(await row.locator('[data-action="check"]').isDisabled());
    const checked = await row.locator('small').textContent();
    assert.ok(checked.includes(labels.checked));
    assert.deepEqual(await page.evaluate(() => window.calls[0]), [
      '/api/live/heartbeat',
      '{"page":true,"playing":false}',
    ]);
    await page.evaluate(() => {
      window.rows[0].status = 'checking';
    });
    await page.clock.runFor(3100);
    assert.equal(await row.locator('[data-action="switch"]').count(), 0);
    assert.equal(await row.locator('small').textContent(), checked);
    await page.evaluate(() => {
      Object.assign(window.rows[0], { status: 'live', pending: false, checkedAt: Date.now() });
    });
    await page.clock.runFor(3000);
    assert.ok(await row.locator('[data-action="switch"]').isEnabled());
    assert.equal(await row.locator('.live-status').textContent(), '');
    await page.clock.runFor(7000);
    const requests = await page.evaluate(() => window.calls.map(([url]) => url));
    assert.equal(requests.filter((url) => url.endsWith('/channels')).length, 3);
    assert.equal(requests.filter((url) => url.endsWith('/heartbeat')).length, 1);
    assert.ok(!requests.includes('/api/live/switch'));
    await page.evaluate(() => {
      window.visibility = (hidden) => {
        Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
        document.dispatchEvent(new Event('visibilitychange'));
      };
      window.visibility(true);
      window.rows[0].pending = true;
      window.visibility(false);
    });
    await spinner.waitFor({ state: 'attached' });
    assert.equal(await row.locator('[data-action="switch"]').count(), 0);
    await page.evaluate(() => window.visibility(true));
    const count = await page.evaluate(() => window.calls.length);
    await page.clock.runFor(16000);
    assert.equal(await page.evaluate(() => window.calls.length), count);
  },
);

browserTest('manual live check updates one channel and leaves the player alone', async (page) => {
  const labels = liveLabels('ru');
  const channels = [
    { id: 2, name: 'Новости', status: 'live', title: 'Эфир', checkedAt: 100000 },
    { id: 3, name: 'Спорт', status: 'offline', checkedAt: 100000 },
  ];
  await page.clock.install();
  await page.evaluate((channels) => {
    window.rows = channels;
    window.posts = [];
    window.fetch = async (url, options) => {
      if (options.method === 'POST' && !url.endsWith('/heartbeat'))
        window.posts.push([url, JSON.parse(options.body)]);
      if (url.endsWith('/check')) {
        if (window.posts.length > 1) return new Response(null, { status: 429 });
        window.rows[0] = { id: 2, name: 'Новости', status: 'unknown', pending: true };
      }
      return Response.json({ ok: true, channels: window.rows, status: 'idle', generation: 0 });
    };
  }, channels);
  await mountRealPart(page, {
    id: 'live-page',
    partName: 'live-page',
    state: { channels, labels },
  });
  const button = page.getByRole('button', { name: 'Проверить: Новости' });
  await page.evaluate(() => {
    window.second = document.querySelector('.live-page li:nth-child(2)');
    window.video = document.querySelector('.live-player video');
  });
  await button.click();
  await page.locator('.live-status[aria-busy="true"]').waitFor({ state: 'attached' });
  assert.ok(await button.isDisabled());
  assert.equal(await page.locator('.live-title').first().textContent(), 'Эфир');
  await page.evaluate(() => {
    Object.assign(window.rows[0], { status: 'offline', pending: false, checkedAt: Date.now() });
  });
  await page.clock.runFor(3100);
  assert.ok(await button.isEnabled());
  assert.equal(await page.locator('[data-action="switch"]').count(), 0);
  assert.deepEqual(await page.evaluate(() => window.posts), [
    ['/api/live/check', { channelId: 2 }],
  ]);
  assert.ok(await page.evaluate(() => window.video.isConnected && window.second.isConnected));
  await button.click();
  await page.getByText(labels.checkLimited).waitFor();
});

browserTest('live channel rows stay in place as availability and titles change', async (page) => {
  await page.addStyleTag({
    content: await readFile(new URL('../../src/static/css/style.css', import.meta.url), 'utf8'),
  });
  const labels = liveLabels('ru');
  const channels = [
    { id: 1, name: 'Канал с длинным названием', status: 'checking' },
    { id: 2, name: 'Следующий канал', status: 'offline' },
  ];
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true });
  });
  await mountRealPart(page, {
    id: 'live-page',
    partName: 'live-page',
    state: { channels, labels },
  });
  for (const width of [360, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    const positions = await page.evaluate(() => {
      const part = window.__VIDIUM_TEST__.instances['live-page'];
      const [channel, next] = part.state.channels;
      return ['checking', 'live', 'checking', 'offline', 'error'].map((status, i) => {
        const title = status === 'live' ? 'Длинное название эфира '.repeat(10) : null;
        const checkedAt = i ? 100000 : null;
        part.set('channels', [{ ...channel, status, title, checkedAt }, next]);
        const [row, sibling] = part.refs.list.children;
        return [
          row.offsetHeight,
          sibling.offsetTop,
          row.querySelector('strong').offsetTop,
          row.querySelector('small').offsetTop,
        ];
      });
    });
    for (const position of positions) assert.deepEqual(position, positions[0]);
  }
});

browserTest('live channel keeps its last result during a check', async (page) => {
  const id = 'live-page';
  const labels = liveLabels('ru');
  const channels = [{ id: 2, name: 'Канал', status: 'live', title: 'Новости', checkedAt: 100000 }];
  await page.clock.install();
  await page.evaluate((channels) => {
    window.rows = channels;
    window.fetch = async () =>
      Response.json({ ok: true, channels: window.rows, status: 'idle', generation: 0 });
  }, channels);
  await mountRealPart(page, { id, partName: id, state: { channels, labels } });
  const row = page.locator('.live-page li');
  const checked = await row.locator('small').textContent();
  await page.evaluate(() => {
    Object.assign(window.rows[0], { status: 'checking', title: null });
  });
  await page.clock.fastForward(15000);
  await row.locator('[aria-busy="true"]').waitFor({ state: 'attached' });
  assert.equal(await row.locator('small').textContent(), checked);
  assert.ok((await row.textContent()).includes('Новости'));
  assert.equal(await row.locator('[data-action="switch"]').count(), 0);
  await page.evaluate(() => {
    Object.assign(window.rows[0], { status: 'offline', checkedAt: 200000 });
  });
  await page.clock.fastForward(15000);
  await row.locator('[aria-busy="false"]').waitFor({ state: 'attached' });
  assert.equal(await row.locator('.live-status').textContent(), '');
  assert.equal(await row.locator('.live-status').getAttribute('aria-busy'), 'false');
  assert.equal(await row.locator('[data-action="switch"]').count(), 0);
});

browserTest(
  'live Stop during a switch ignores the late reply and keeps status updates',
  async (page) => {
    const id = 'live-page';
    const labels = liveLabels('ru');
    const channels = [{ id: 2, name: 'Новости', status: 'live' }];
    await page.clock.install();
    await page.evaluate((channels) => {
      window.source = { generation: 0, status: 'idle', channelId: null };
      window.fetch = async (url) => {
        if (url.endsWith('/switch')) {
          return new Promise((resolve) => {
            window.accept = () =>
              resolve({ ok: true, json: async () => ({ ok: true, generation: 1 }) });
          });
        }
        return { ok: true, json: async () => ({ ok: true, channels, ...window.source }) };
      };
    }, channels);
    await mountRealPart(page, { id, partName: id, state: { channels, labels } });
    await page.getByText(labels.choose).waitFor();
    await page.locator('[data-action="switch"]').click();
    await page.getByText(labels.stop, { exact: true }).click();
    await page.evaluate(() => {
      window.source = { generation: 1, status: 'live', channelId: 2 };
      window.accept();
    });
    await page.clock.fastForward(3000);
    await page.getByText(labels.stopped).waitFor();
    assert.equal(await page.locator('video').getAttribute('src'), null);
    assert.equal(await page.locator('.live-status').textContent(), labels.current);
    for (const [status, label] of [
      ['error', labels.unavailable],
      ['ended', labels.ended],
    ]) {
      await page.evaluate((status) => {
        window.source = { generation: 1, status, channelId: null };
      }, status);
      await page.clock.fastForward(3000);
      assert.equal(await page.locator('[data-ref="indicator"]').textContent(), label);
    }
  },
);

browserTest(
  'live status recovers after a timeout without AbortSignal static helpers',
  async (page) => {
    const id = 'live-page';
    const labels = liveLabels('ru');
    await page.clock.install();
    await page.evaluate(() => {
      AbortSignal.any = undefined;
      AbortSignal.timeout = undefined;
      window.fetch = async (url, { signal }) => {
        if (url.endsWith('/status') && !window.firstStatus) {
          window.firstStatus = signal;
          return new Promise((_, reject) => {
            signal.addEventListener('abort', () =>
              reject(new DOMException('Timeout', 'AbortError')),
            );
          });
        }
        return {
          ok: true,
          json: async () => ({ ok: true, channels: [], status: 'idle', generation: 0 }),
        };
      };
    });
    await mountRealPart(page, { id, partName: id, state: { channels: [], labels } });
    await page.clock.runFor(10500);
    assert.ok(await page.evaluate(() => window.firstStatus.aborted));
    assert.equal(await page.locator('[data-ref="indicator"]').textContent(), labels.unavailable);
    await page.clock.runFor(3000);
    assert.equal(await page.locator('[data-ref="indicator"]').textContent(), labels.choose);
    assert.ok(await page.locator('[data-ref="error"]').isHidden());
  },
);

browserTest('live pause stops heartbeats and Play waits for a fresh generation', async (page) => {
  const id = 'live-page';
  const labels = liveLabels('en');
  const channels = [{ id: 2, name: 'News', status: 'live' }];
  await page.clock.install();
  await page.evaluate((channels) => {
    Element.prototype.requestFullscreen = undefined;
    window.streams = [];
    window.beats = [];
    window.pending = [];
    window.fetch = async (url, options) => {
      if (url.endsWith('/heartbeat')) window.beats.push(JSON.parse(options.body));
      if (url.endsWith('/status')) {
        const generation = window.defer
          ? await new Promise((resolve) => window.pending.push(resolve))
          : 1;
        return {
          ok: true,
          json: async () => ({ ok: true, generation, status: 'live', channelId: 2 }),
        };
      }
      return { ok: true, json: async () => ({ ok: true, channels }) };
    };
    Object.defineProperty(HTMLMediaElement.prototype, 'src', {
      set(url) {
        window.streams.push(url);
      },
    });
    HTMLMediaElement.prototype.play = async function () {
      this.dispatchEvent(new Event('playing'));
    };
  }, channels);
  await mountRealPart(page, { id, partName: id, state: { channels, labels } });
  assert.ok(await page.locator('[data-action="fullscreen"]').isHidden());
  await page.clock.runFor(15000);
  assert.deepEqual(await page.evaluate(() => window.streams), []);
  assert.equal(await page.evaluate(() => window.beats.some((beat) => beat.playing)), false);
  await page.getByRole('button', { name: labels.play }).click();
  await page.locator('video').dispatchEvent('pause');
  await page.clock.runFor(60000);
  assert.equal(await page.locator('[data-ref="indicator"]').textContent(), labels.stopped);
  const beats = await page.evaluate(() => window.beats);
  assert.equal(beats.filter((beat) => beat.playing).length, 1);
  assert.ok(beats.filter((beat) => beat.page).length >= 4);
  await page.evaluate(() => {
    window.defer = true;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.getByRole('button', { name: labels.play }).click();
  await page.evaluate(() => window.pending[0](2));
  assert.deepEqual(await page.evaluate(() => window.streams), ['/live/stream?generation=1']);
  await page.evaluate(() => window.pending[1](3));
  assert.deepEqual(await page.evaluate(() => window.streams), [
    '/live/stream?generation=1',
    '/live/stream?generation=3',
  ]);
  await page.locator('video').dispatchEvent('pause');
  await page.getByRole('button', { name: labels.play }).click();
  await page.getByRole('button', { name: labels.stop }).click();
  await page.evaluate(() => window.pending[2](4));
  assert.equal(await page.evaluate(() => window.streams.length), 2);
  assert.equal(await page.locator('[data-ref="indicator"]').textContent(), labels.stopped);
});

browserTest('live player separates local intent, worker state and media events', async (page) => {
  const id = 'live-page';
  const labels = liveLabels('ru');
  const channels = [2, 3, 4].map((id) => ({ id, name: `Channel ${id}`, status: 'live' }));
  await page.clock.install();
  await page.evaluate((channels) => {
    AbortSignal.any = undefined;
    AbortSignal.timeout = undefined;
    window.source = {
      ok: true,
      generation: 1,
      status: 'live',
      channelId: 2,
      actualHeight: 360,
      title: '<News>',
    };
    window.beats = [];
    window.selections = [];
    const reply = (data) => ({ ok: true, json: async () => structuredClone(data) });
    window.fetch = async (url, options) => {
      if (url.endsWith('/status')) {
        if (window.defer)
          return new Promise((resolve) => {
            window.pendingStatus = options.signal;
            const snapshot = structuredClone(window.source);
            window.late = () => resolve(reply(snapshot));
          });
        return reply(window.source);
      }
      if (url.endsWith('/heartbeat')) window.beats.push(JSON.parse(options.body));
      if (url.endsWith('/switch')) {
        window.selections.push(JSON.parse(options.body));
        if (window.limited) return new Response(null, { status: 429 });
        if (window.stale) return new Response(null, { status: 409 });
        Object.assign(window.source, { generation: 2, channelId: 3, status: 'starting' });
        return reply({ ok: true, generation: 2 });
      }
      return reply({ ok: true, channels });
    };
    window.block = true;
    Object.defineProperty(HTMLMediaElement.prototype, 'src', {
      set(url) {
        this.stream = url;
      },
    });
    HTMLMediaElement.prototype.play = async function () {
      window.video = this;
      if (window.block) throw new DOMException('blocked', 'NotAllowedError');
      this.dispatchEvent(new Event('playing'));
    };
  }, channels);
  await mountRealPart(page, { id, partName: id, state: { channels, labels } });
  const indicator = () => page.locator('[data-ref="indicator"]').textContent();
  const quality = () => page.locator('[data-ref="quality"]').textContent();
  const toggle = () => page.locator('[data-action="toggle"]').click();
  const beats = () => page.evaluate(() => window.beats.filter((beat) => beat.playing));
  const tick = () => page.clock.fastForward(3000);
  assert.equal(await page.evaluate(() => !!window.video), false);
  await toggle();
  assert.equal(await indicator(), labels.blocked);
  await page.clock.fastForward(15000);
  assert.deepEqual(await beats(), []);
  await page.evaluate(() => {
    window.block = false;
  });
  await toggle();
  assert.equal(await indicator(), labels.playing);
  assert.equal(await quality(), '360p');
  assert.equal(await page.locator('[data-ref="program"]').textContent(), 'Channel 2');
  await page.evaluate(() => {
    Object.defineProperty(window.video, 'videoHeight', { value: 480, configurable: true });
    window.video.dispatchEvent(new Event('loadedmetadata'));
  });
  assert.equal(await quality(), '480p');
  await page.evaluate(() => {
    Object.defineProperty(window.video, 'videoHeight', { value: 240 });
    window.video.dispatchEvent(new Event('resize'));
    window.video.dispatchEvent(new Event('waiting'));
  });
  assert.equal(await quality(), '240p');
  assert.equal(await indicator(), labels.waiting);
  assert.equal(await page.locator('[data-action="volume"]').count(), 0);
  await page.addStyleTag({
    content: await readFile(new URL('../../src/static/css/style.css', import.meta.url), 'utf8'),
  });
  await page.getByText(labels.fullscreen).click();
  await page.waitForFunction(() => document.fullscreenElement?.className === 'live-player');
  for (const width of [768, 1280]) {
    await page.setViewportSize({ width, height: 720 });
    const centers = await page
      .locator('.live-controls button, .live-mode label')
      .evaluateAll((nodes) =>
        nodes.map((node) => {
          const { y, height } = node.getBoundingClientRect();
          return y + height / 2;
        }),
      );
    assert.equal(centers.length, 4);
    assert.ok(Math.max(...centers) - Math.min(...centers) < 1);
  }
  await page.getByText(labels.exit).click();
  await page.waitForFunction(() => !document.fullscreenElement);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    window.defer = true;
  });
  await page.clock.fastForward(15000);
  assert.deepEqual(await beats(), Array(2).fill({ page: false, playing: true, generation: 1 }));
  await page.evaluate(() => {
    window.defer = false;
  });
  await page.evaluate(() => {
    window.stale = true;
  });
  await page.locator('[data-id="3"]').click();
  await page.getByText(labels.retryChannel).waitFor();
  await page.evaluate(() => {
    window.stale = false;
  });
  await page.locator('[data-id="3"]').click();
  await page.evaluate(() => window.late());
  assert.equal(await indicator(), labels.starting);
  assert.equal((await beats()).at(-1).generation, 2);
  await page.evaluate(() => {
    window.source.status = 'reconnecting';
  });
  await tick();
  assert.equal(await indicator(), labels.reconnecting);
  await page.evaluate(() => {
    window.source.status = 'live';
  });
  await tick();
  assert.equal(await page.evaluate(() => window.video.stream), '/live/stream?generation=2');
  for (const type of ['ended', 'error']) {
    await page.evaluate((type) => {
      Object.defineProperty(window.video, type, { value: true, configurable: true });
      window.video.dispatchEvent(new Event('pause'));
      window.video.dispatchEvent(new Event(type));
      delete window.video[type];
    }, type);
    assert.equal(await indicator(), labels.interrupted);
    await tick();
    assert.equal(await indicator(), labels.playing);
  }
  await page.clock.fastForward(31000);
  await page.locator('video').dispatchEvent('error');
  assert.equal(await indicator(), labels.interrupted);
  await tick();
  assert.equal(await indicator(), labels.playing);
  await page.evaluate(() => {
    window.limited = true;
    Object.defineProperty(document, 'hidden', { value: false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.locator('[data-id="4"]').click();
  await page.getByText(labels.limited).waitFor();
  await toggle();
  const count = (await beats()).length;
  await page.evaluate(() => {
    Object.assign(window.source, { generation: 3, channelId: 4 });
  });
  await page.clock.fastForward(60000);
  assert.equal((await beats()).length, count);
  assert.equal(await indicator(), labels.stopped);
  assert.equal(await page.evaluate(() => window.video.stream), '/live/stream?generation=2');
  await toggle();
  assert.equal(await page.evaluate(() => window.video.stream), '/live/stream?generation=3');
  assert.deepEqual(await page.evaluate(() => window.selections), [
    { channelId: 3 },
    { channelId: 3 },
    { channelId: 4 },
  ]);
  await page.evaluate(() => {
    window.defer = true;
  });
  await tick();
  assert.equal(await page.evaluate(() => window.pendingStatus.aborted), false);
  await destroyPart(page, id);
  assert.ok(await page.evaluate(() => window.pendingStatus.aborted));
  const before = await beats();
  await page.evaluate(() => window.video.dispatchEvent(new Event('playing')));
  await page.clock.fastForward(30000);
  assert.deepEqual(await beats(), before);
});

browserTest(
  'live HLS choice is local, cancellable and bounded across generations',
  async (page) => {
    const labels = liveLabels('en');
    await page.clock.install();
    await page.setViewportSize({ width: 350, height: 700 });
    await page.evaluate(() => {
      AbortSignal.any = undefined;
      AbortSignal.timeout = undefined;
      localStorage.setItem('vidium.live.playbackMode', 'hls');
      window.streams = [];
      window.pending = [];
      window.beats = [];
      window.generation = 1;
      HTMLMediaElement.prototype.canPlayType = () => 'maybe';
      Object.defineProperty(HTMLMediaElement.prototype, 'src', {
        set(url) {
          window.streams.push(url);
        },
      });
      HTMLMediaElement.prototype.play = async function () {
        this.dispatchEvent(new Event('playing'));
        if (window.deferPlay)
          await new Promise((_, reject) => {
            window.rejectPlay = reject;
          });
      };
      window.fetch = async (url, options) => {
        if (url.includes('m3u8')) {
          if (window.unavailable) return new Response(null, { status: 503 });
          return new Promise((resolve) =>
            window.pending.push(() => resolve(new Response('#EXTM3U'))),
          );
        }
        if (url.endsWith('/heartbeat')) window.beats.push(JSON.parse(options.body));
        if (url.endsWith('/switch')) window.switched = true;
        const source = {
          ok: true,
          channels: [],
          generation: window.generation,
          status: window.statusValue || 'live',
          channelId: 2,
        };
        return { ok: true, json: async () => source };
      };
    });
    await mountRealPart(page, {
      id: 'live-page',
      partName: 'live-page',
      state: { channels: [], labels, playbackMode: 'mp4' },
    });
    const hls = page.getByRole('radio', { name: 'HLS (Apple)' });
    const mp4 = page.getByRole('radio', { name: 'MP4' });
    const toggle = () => page.locator('[data-action="toggle"]').click();
    const streams = () => page.evaluate(() => window.streams);
    assert.ok(await hls.isChecked());
    await mp4.check();
    assert.equal(
      await page.evaluate(() => localStorage.getItem('vidium.live.playbackMode')),
      'mp4',
    );
    await hls.check();
    assert.deepEqual(await streams(), []);
    assert.equal(
      await page.evaluate(() => window.beats.some((b) => b.playing) || window.pending.length),
      0,
    );
    await toggle();
    await mp4.check();
    await page.evaluate(() => window.pending.shift()());
    await page.clock.fastForward(6000);
    assert.deepEqual(await streams(), ['/live/stream?generation=1']);
    await hls.check();
    await page.evaluate(() => {
      window.deferPlay = true;
      window.pending.shift()();
    });
    await page.clock.fastForward(6000);
    assert.deepEqual(await streams(), [
      '/live/stream?generation=1',
      '/live/hls/index.m3u8?generation=1',
    ]);
    await page.evaluate(() => {
      window.deferPlay = false;
      window.generation = 2;
      window.statusValue = 'reconnecting';
    });
    await page.clock.fastForward(3000);
    await page.evaluate(() => window.rejectPlay(new DOMException('late', 'NotAllowedError')));
    await mp4.check();
    await hls.check();
    await page.evaluate(() => {
      window.statusValue = 'live';
    });
    await page.clock.fastForward(3000);
    await toggle();
    await page.evaluate(() => window.pending.shift()());
    assert.equal((await streams()).length, 2);
    await page.evaluate(() => {
      window.unavailable = true;
    });
    await toggle();
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['live-page'].state.stream === 2,
    );
    await page.clock.fastForward(46000);
    assert.equal(await page.locator('[data-ref="indicator"]').textContent(), labels.hlsFailed);
    assert.ok(await hls.isChecked());
    assert.equal(await page.evaluate(() => !!window.switched), false);
    const count = await page.evaluate(() => window.beats.filter((b) => b.playing).length);
    await page.clock.fastForward(30000);
    assert.equal(await page.evaluate(() => window.beats.filter((b) => b.playing).length), count);
    await page.evaluate(() => {
      window.unavailable = false;
    });
    await toggle();
    // The first failure is followed by stable playback. The next three
    // count together, even when a long buffering interval separates them.
    for (let i = 0; i < 4; i++) {
      await page.evaluate(() => window.pending.shift()());
      assert.equal((await streams()).at(-1), '/live/hls/index.m3u8?generation=2');
      if (i === 1) await page.clock.fastForward(31000);
      if (i === 2) {
        await page.locator('video').dispatchEvent('waiting');
        await page.clock.fastForward(31000);
        await page.locator('video').dispatchEvent('playing');
      }
      await page.locator('video').dispatchEvent('error');
      await page.clock.fastForward(3000);
    }
    assert.equal(await page.locator('[data-ref="indicator"]').textContent(), labels.hlsFailed);
    assert.equal(await page.evaluate(() => window.pending.length), 0);
  },
);

for (const supported of [true, false])
  browserTest(`live mode handles storage and support (${supported})`, async (page) => {
    await page.evaluate((supported) => {
      localStorage.setItem('vidium.live.playbackMode', 'hls');
      if (supported)
        Object.defineProperty(window, 'localStorage', {
          get() {
            throw new Error('disabled');
          },
        });
      HTMLMediaElement.prototype.canPlayType = () => (supported ? 'probably' : '');
      window.fetch = async () =>
        Response.json({ ok: true, channels: [], status: 'idle', generation: 0 });
    }, supported);
    await mountRealPart(page, {
      id: 'live-page',
      partName: 'live-page',
      state: { labels: liveLabels('ru'), channels: [], playbackMode: 'mp4' },
    });
    const hls = page.locator('[value="hls"]');
    assert.ok(await page.locator('[value="mp4"]').isChecked());
    assert.equal(await hls.isEnabled(), supported);
    assert.equal(await page.locator('[data-ref="noHls"]').isVisible(), !supported);
    if (supported) await hls.check();
    assert.equal(await page.locator('video').getAttribute('src'), null);
  });

function cinemaState(isAdmin = true) {
  return {
    isAdmin,
    page: 1,
    pageCount: 1,
    pending: false,
    error: '',
    locationHref: '',
    labels: {
      title: 'Cinema',
      create: 'Add video',
      create_hint: 'Create a record first. Transfer instructions will appear below.',
      library: 'Videos in cinema',
      name: 'Title',
      add: 'Add film',
      waiting: 'Waiting for file',
      watch: 'Watch',
      delete: 'Delete record and file',
      confirm: 'Irreversible. Stop SSH transfer first.',
      instructions: 'Transfer then rename',
      error: 'Action failed',
      empty: 'No films',
      previous: 'Previous',
      next: 'Next',
    },
    items: [
      {
        uid: UID_ONE,
        title: '<b>Film</b>',
        ready: false,
        expectedPath: '/private/cinema/film.mp4',
        commands: 'rsync then rename',
      },
    ],
  };
}

browserTest(
  'cinema creates with one field, escapes titles and reports API errors',
  async (page) => {
    const bodies = [];
    await page.route('**/api/admin/cinema/video', (route) => {
      bodies.push(route.request().postDataJSON());
      return route.fulfill({ status: bodies.length === 1 ? 500 : 201, json: {} });
    });
    await page.route('**/cinema', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<html><body>Reloaded</body></html>' }),
    );
    await mountRealPart(page, { partName: 'cinema-page', id: 'cinema-page', state: cinemaState() });
    assert.equal(await page.locator('form input').count(), 1);
    assert.equal(await page.locator('.cinema-item h3 b').count(), 0);
    assert.equal(await page.locator('.cinema-item h3').textContent(), '<b>Film</b>');
    assert.equal(await page.locator('a[href*="/cinema/v/"]').count(), 0);
    assert.match(await page.locator('.cinema-item').textContent(), /Waiting for file/);
    await page.locator('input[name="title"]').fill(' New film ');
    await page.locator('button[type="submit"]').click();
    await page.waitForFunction(
      () => document.querySelector('[role="alert"]').textContent === 'Action failed',
    );
    assert.deepEqual(bodies[0], { title: 'New film' });
    await page.locator('button[type="submit"]').click();
    await page.waitForURL('**/cinema');
    assert.equal(bodies.length, 2);
  },
);

browserTest(
  'cinema ready view hides admin instructions from user and confirms deletion for admin',
  async (page) => {
    const state = cinemaState(false);
    state.items[0].ready = true;
    delete state.items[0].expectedPath;
    delete state.items[0].commands;
    await mountRealPart(page, { partName: 'cinema-page', id: 'cinema-page', state });
    assert.equal(await page.locator(`a[href="/cinema/v/${UID_ONE}"]`).textContent(), 'Watch');
    assert.equal(await page.locator('form, details, button').count(), 0);
    await destroyPart(page, 'cinema-page');
    await preparePage(page, { 'cinema-page': cinemaState() });
    await mountRealPart(page, {
      partName: 'cinema-page',
      id: 'cinema-admin',
      params: { microState: cinemaState() },
    });
    let deletes = 0;
    await page.route('**/api/admin/cinema/video/delete', (route) => {
      deletes++;
      assert.deepEqual(route.request().postDataJSON(), { uid: UID_ONE });
      return route.fulfill({ status: deletes === 1 ? 500 : 200, json: {} });
    });
    await page.route('**/cinema?page=1', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<html><body>Deleted</body></html>' }),
    );
    page.once('dialog', (dialog) => dialog.dismiss());
    await page.locator('[data-action="delete"]').click();
    assert.equal(deletes, 0);
    page.once('dialog', (dialog) => {
      assert.match(dialog.message(), /<b>Film<\/b>[\s\S]*Irreversible/);
      return dialog.accept();
    });
    await page.locator('[data-action="delete"]').click();
    await page.waitForFunction(
      () => document.querySelector('[role="alert"]').textContent === 'Action failed',
    );
    assert.equal(deletes, 1);
    page.once('dialog', (dialog) => dialog.accept());
    await page.locator('[data-action="delete"]').click();
    await page.waitForURL('**/cinema?page=1');
    assert.equal(deletes, 2);
  },
);

browserTest('cinema navigation moves from header to pinned sidebar below uploads', async (page) => {
  await mountRealPart(page, {
    partName: 'nav-controls',
    id: 'guest-nav',
    state: navState({ isGuest: true, isAdmin: false, cinemaLabel: 'Cinema' }),
  });
  assert.equal(await page.locator('a[href="/cinema"]').count(), 0);
  await destroyPart(page, 'guest-nav');
  await mountRealPart(page, {
    partName: 'nav-controls',
    id: 'user-nav',
    params: { microState: navState({ isGuest: false, isAdmin: false, cinemaLabel: 'Cinema' }) },
  });
  assert.equal(await page.locator('a[href="/cinema"]').count(), 0);
  await destroyPart(page, 'user-nav');
  await mountRealPart(page, {
    partName: 'feed-page',
    id: 'feed-page',
    params: {
      microState: feedPageState({
        systemFeedLinks: [
          { href: '/feed', tag: 'all', label: 'All' },
          { href: '/feed/manual', tag: 'manual', label: 'Uploads' },
          { href: '/cinema', label: 'Cinema' },
        ],
      }),
    },
  });
  assert.equal(await page.locator('.sidebar-system a').last().textContent(), 'Cinema');
  assert.equal(await page.locator('a[href="/feed/manual"] + a').getAttribute('href'), '/cinema');
  await page.locator('[data-action="sidebar-mode"][data-mode="tags"]').click();
  assert.equal(await page.locator('.sidebar-system a[href="/cinema"]').count(), 1);
});

browserTest(
  'politics checkbox is private, restores on failure and reloads after saving',
  async (page) => {
    await mountRealPart(page, {
      partName: 'nav-controls',
      id: 'guest-nav',
      state: navState({ isGuest: true, isAdmin: false }),
    });
    assert.equal(await page.locator('[data-action="toggle-politics"]').count(), 0);
    assert.equal(
      await page.locator('[data-action="reload"]').getAttribute('aria-label'),
      'Refresh',
    );
    assert.equal(await page.locator('[data-action="reload"] svg').count(), 1);
    await destroyPart(page, 'guest-nav');

    let requests = 0;
    await page.route('**/api/feed/politics', (route) => {
      assert.deepEqual(route.request().postDataJSON(), { showPolitics: false });
      requests += 1;
      return route.fulfill({
        status: requests === 1 ? 500 : 200,
        json: requests === 1 ? { error: 'failure' } : { ok: true, showPolitics: false },
      });
    });
    await mountRealPart(page, {
      partName: 'nav-controls',
      id: 'user-nav',
      params: {
        microState: navState({ isGuest: false, isAdmin: true }),
      },
    });
    await page.addStyleTag({
      content: await readFile(new URL('../../src/static/css/style.css', import.meta.url), 'utf8'),
    });
    await page.evaluate(() => {
      const nav = document.createElement('nav');
      nav.className = 'nav';
      nav.innerHTML = `<div class="nav-inner">
      <div class="nav-brand"><a class="nav-logo" href="/" aria-label="paguo"><span class="nav-logo-text">paguo</span><img class="nav-logo-icon" src="/static/favicon.png" alt="" aria-hidden="true"></a><div class="media-queue-open">○</div></div>
      <div class="nav-links"></div>
    </div>`;
      nav.querySelector('.nav-links').append(document.querySelector('.nav-controls'));
      document.body.prepend(nav);
    });
    for (const width of [320, 375, 400, 401, 520, 768]) {
      await page.setViewportSize({ width, height: 800 });
      const layout = await page.evaluate(() => {
        const brand = document.querySelector('.nav-brand').getBoundingClientRect();
        const links = document.querySelector('.nav-links').getBoundingClientRect();
        const controls = document.querySelector('.nav-controls').getBoundingClientRect();
        return {
          singleRow: Math.abs(brand.top + brand.height / 2 - (links.top + links.height / 2)) < 2,
          fits: controls.right <= document.documentElement.clientWidth,
          iconVisible:
            getComputedStyle(document.querySelector('.nav-logo-icon')).display !== 'none',
          textVisible:
            getComputedStyle(document.querySelector('.nav-logo-text')).display !== 'none',
          navHeight: document.querySelector('.nav').getBoundingClientRect().height,
        };
      });
      assert.equal(layout.singleRow, true, `header rows at ${width}px`);
      assert.equal(layout.fits, true, `header controls overflow at ${width}px`);
      assert.equal(layout.iconVisible, width <= 520);
      assert.equal(layout.textVisible, width > 520);
      assert.equal(layout.navHeight, 56);
    }
    const checkbox = page.locator('[data-action="toggle-politics"]');
    assert.equal(await checkbox.isChecked(), true);
    assert.equal(await page.locator('.nav-politics span').textContent(), 'политика');
    assert.equal(
      await page.locator('.nav-controls > :first-child').getAttribute('class'),
      'nav-edit nav-politics',
    );
    assert.equal(
      await page.locator('.nav-controls > :nth-child(3)').getAttribute('class'),
      'nav-dropdown',
    );
    await checkbox.uncheck();
    await page.waitForFunction(
      () => document.querySelector('[data-ref="politicsError"]').textContent === 'Save failed',
    );
    assert.equal(await checkbox.isChecked(), true);
    assert.equal(await checkbox.isEnabled(), true);
    await checkbox.uncheck();
    await page.waitForLoadState('load');
    await page.waitForFunction(() => !document.querySelector('[data-action="toggle-politics"]'));
    assert.equal(requests, 2);
  },
);

browserTest(
  'cinema form is separate from library and fits wide and narrow screens',
  async (page) => {
    await mountRealPart(page, { partName: 'cinema-page', id: 'cinema-page', state: cinemaState() });
    await page.addStyleTag({
      content: await readFile(new URL('../../src/static/css/style.css', import.meta.url), 'utf8'),
    });
    assert.equal(await page.locator('.cinema-create form').count(), 1);
    assert.equal(await page.locator('.cinema-create .cinema-item').count(), 0);
    assert.equal(await page.locator('.cinema-library .cinema-item').count(), 1);
    assert.equal(await page.locator('.cinema-create [role="alert"]').isHidden(), true);
    for (const width of [1920, 375]) {
      await page.setViewportSize({ width, height: 900 });
      const panel = await page.locator('.cinema-create').boundingBox();
      const input = await page.locator('input[name="title"]').boundingBox();
      const button = await page.locator('button[type="submit"]').boundingBox();
      const library = await page.locator('.cinema-library').boundingBox();
      assert.ok(panel.width <= 640);
      assert.ok(input.x >= panel.x && input.x + input.width <= panel.x + panel.width);
      assert.ok(button.width < input.width * 0.6);
      assert.ok(button.y >= input.y + input.height);
      assert.ok(library.y > panel.y + panel.height);
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        true,
      );
    }
  },
);

browserTest(
  'cinema player reuses controls and resume without YouTube-only requests or sharing',
  async (page) => {
    const requests = [];
    page.on('request', (request) => requests.push(new URL(request.url()).pathname));
    const state = {
      ...playerState(),
      kind: 'video',
      recordPlay: false,
      shareAvailable: false,
      thumbSrc: '',
      channelName: 'Cinema',
      channelHref: '/cinema',
      chapters: [],
      mediaSrc: `/cinema/media/${UID_ONE}`,
      resumeKey: `vidium:player-position:cinema:${UID_ONE}`,
    };
    await page.clock.install({ time: new Date('2026-08-16T12:00:00Z') });
    await mountRealPart(page, { partName: 'player-page', id: 'player-cinema', state });
    await mockPlayerMedia(page, 'player-cinema', { duration: 1800, currentTime: 100 });
    await page.locator('[data-ref="media"]').dispatchEvent('loadedmetadata');
    await page.locator('[data-action="toggle-play"]').click();
    await page.locator('[data-action="seek"][data-seek="15"]').click();
    await page.locator('[data-action="toggle-rate"]').click();
    await page.clock.runFor(5000);
    assert.equal(await page.locator('.player-channel').getAttribute('href'), '/cinema');
    assert.equal(await page.locator('[data-action="share"], img, .player-chapters').count(), 0);
    assert.equal((await partState(page, 'player-cinema')).paused, false);
    assert.equal((await partState(page, 'player-cinema')).playbackRate, 1.25);
    assert.equal(
      await page.evaluate((key) => JSON.parse(localStorage.getItem(key)).time, state.resumeKey),
      115,
    );
    assert.ok(
      !requests.some((path) => /^\/(api\/play|t\/|media\/[av]\/|api\/download)/.test(path)),
    );
  },
);

test('frontend fixture serves only safe browser modules with JavaScript MIME', async () => {
  const engine = await fetch(`${harness.origin}/engine/core.js`);
  assert.equal(engine.status, 200);
  assert.match(engine.headers.get('content-type') ?? '', /^text\/javascript; charset=utf-8$/);

  const part = await fetch(`${harness.origin}/parts/feed-page/index.js`);
  assert.equal(part.status, 200);
  assert.match(part.headers.get('content-type') ?? '', /^text\/javascript; charset=utf-8$/);
  assert.doesNotMatch(await part.text(), /baker/);

  const baker = await fetch(`${harness.origin}/parts/feed-page/baker.ts`);
  assert.equal(baker.status, 404);

  const fixtureUrl = new URL(harness.origin);
  const traversalStatus = await new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: fixtureUrl.hostname,
        port: fixtureUrl.port,
        path: '/parts/%2e%2e/engine/core.js',
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      },
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(traversalStatus, 403);
});

browserTest('engine escape covers all five HTML-sensitive characters', async (page) => {
  const escaped = await page.evaluate(async () => {
    const { escape: htmlEscape } = await import('/engine/core.js');
    return htmlEscape(`<>&"'`);
  });
  assert.equal(escaped, '&lt;&gt;&amp;&quot;&#39;');
});

browserTest('engine baked state wins over microState', async (page) => {
  const result = await mountCustomPart(page, {
    id: 'priority',
    state: { source: 'baked' },
    params: { microState: { source: 'fallback' } },
    source: `({
      template: (state) => '<div data-ref="value">' + state.source + '</div>',
      templates: {},
      handlers: { state: {} },
    })`,
  });
  assert.equal(result.state.source, 'baked');
  assert.match(result.html, />baked</);
});

browserTest('engine falls back to microState when baked slice is absent', async (page) => {
  await preparePage(page, {});
  const state = await page.evaluate(async () => {
    const anchor = document.createElement('script');
    anchor.setAttribute('mount-dot', 'mount-dot-fallback');
    document.body.append(anchor);
    const { mount } = await import('/engine/core.js');
    return mount(
      { template: () => '<div></div>', templates: {}, handlers: { state: {} } },
      { id: 'fallback', microState: { source: 'micro' } },
    ).state;
  });
  assert.deepEqual(state, { source: 'micro' });
});

browserTest('engine defaults initial state to an empty object', async (page) => {
  await preparePage(page, {});
  const state = await page.evaluate(async () => {
    const anchor = document.createElement('script');
    anchor.setAttribute('mount-dot', 'mount-dot-empty');
    document.body.append(anchor);
    const { mount } = await import('/engine/core.js');
    return mount(
      { template: () => '<div></div>', templates: {}, handlers: { state: {} } },
      { id: 'empty' },
    ).state;
  });
  assert.deepEqual(state, {});
});

browserTest('engine rejects non-string, empty, and multi-root templates', async (page) => {
  await preparePage(page, {});
  const messages = await page.evaluate(async () => {
    const { mount } = await import('/engine/core.js');
    const results = [];
    const values = [null, '', '<i></i><b></b>'];
    for (const [index, value] of values.entries()) {
      const id = `invalid-template-${index}`;
      const anchor = document.createElement('script');
      anchor.setAttribute('mount-dot', `mount-dot-${id}`);
      document.body.append(anchor);
      try {
        mount({ template: () => value, handlers: {} }, { id });
      } catch (error) {
        results.push(error.message);
      }
    }
    return results;
  });
  assert.deepEqual(messages, [
    'Template must return a string',
    'Template must return exactly one root element, got 0',
    'Template must return exactly one root element, got 2',
  ]);
});

browserTest('engine rejects duplicate refs, ids, and MacroState owner paths', async (page) => {
  await preparePage(page, {});
  const messages = await page.evaluate(async () => {
    const engine = await import('/engine/core.js');
    const anchor = (id) => {
      const node = document.createElement('script');
      node.setAttribute('mount-dot', `mount-dot-${id}`);
      document.body.append(node);
    };
    const simple = { template: () => '<div></div>', handlers: { state: {} } };
    const errors = [];

    anchor('refs');
    try {
      engine.mount(
        { template: () => '<div data-ref="same"><i data-ref="same"></i></div>', handlers: {} },
        { id: 'refs' },
      );
    } catch (error) {
      errors.push(error.message);
    }

    anchor('duplicate');
    engine.mount(simple, { id: 'duplicate' });
    anchor('duplicate');
    try {
      engine.mount(simple, { id: 'duplicate' });
    } catch (error) {
      errors.push(error.message);
    }

    anchor('macro');
    engine.mount(simple, { id: 'macro', expose: ['path.value'] });
    anchor('macro.path');
    try {
      engine.mount(simple, { id: 'macro.path', expose: ['value'] });
    } catch (error) {
      errors.push(error.message);
    }
    return errors;
  });
  assert.match(messages[0], /Duplicate data-ref="same"/);
  assert.equal(messages[1], 'Duplicate part id duplicate');
  assert.equal(messages[2], 'Duplicate MacroState owner path macro.path.value');
});

browserTest('engine collects refs from the root and descendants', async (page) => {
  await mountCustomPart(page, {
    id: 'refs-all',
    source: `({
      template: () => '<section data-ref="root"><span data-ref="child"></span></section>',
      templates: {}, handlers: { state: {} },
    })`,
  });
  const refs = await page.evaluate(() => ({
    root: window.__VIDIUM_TEST__.instance.refs.root === window.__VIDIUM_TEST__.instance.root,
    child: window.__VIDIUM_TEST__.instance.refs.child.tagName,
  }));
  assert.deepEqual(refs, { root: true, child: 'SPAN' });
});

browserTest('engine delegated events use the first matching handler', async (page) => {
  await mountCustomPart(page, {
    id: 'delegation',
    state: { calls: '' },
    source: `({
      template: () => '<div><button class="specific" data-action="go"><span>go</span></button></div>',
      templates: {},
      handlers: {
        events: {
          'click [data-action="go"]': (part) => part.set('calls', part.state.calls + 'first'),
          'click .specific': (part) => part.set('calls', part.state.calls + 'second'),
        },
        state: { calls: () => {} },
      },
    })`,
  });
  await page.locator('button span').click();
  assert.equal(await page.evaluate(() => window.__VIDIUM_TEST__.instance.state.calls), 'first');
});

browserTest('engine events change state and state handlers own the DOM update', async (page) => {
  await mountCustomPart(page, {
    id: 'event-state-dom',
    state: { count: 0 },
    source: `({
      template: (state) => '<button data-action="increment" data-ref="button">' + state.count + '</button>',
      templates: {},
      handlers: {
        events: { 'click [data-action="increment"]': (part) => part.set('count', part.state.count + 1) },
        state: { count: (part, value) => { part.refs.button.textContent = String(value); } },
      },
    })`,
  });
  await page.locator('button').click();
  assert.equal(await page.locator('button').textContent(), '1');
  assert.equal(await page.evaluate(() => window.__VIDIUM_TEST__.instance.state.count), 1);
});

browserTest('engine single and batch set are atomic and equality is a no-op', async (page) => {
  await mountCustomPart(page, {
    id: 'sets',
    state: { a: 1, b: 2 },
    source: `({
      template: () => '<div></div>', templates: {},
      handlers: { state: {
        a: (part, value, oldValue) => (part.private.calls ??= []).push(['a', value, oldValue, part.state.b]),
        b: (part, value, oldValue) => (part.private.calls ??= []).push(['b', value, oldValue, part.state.a]),
      } },
    })`,
  });
  const result = await page.evaluate(() => {
    const part = window.__VIDIUM_TEST__.instance;
    part.set('a', 3);
    part.set({ a: 4, b: 5 });
    part.set({ a: 4, b: 5 });
    return { state: part.state, calls: part.private.calls };
  });
  assert.deepEqual(result.state, { a: 4, b: 5 });
  assert.deepEqual(result.calls, [
    ['a', 3, 1, 2],
    ['a', 4, 3, 5],
    ['b', 5, 2, 4],
  ]);
});

browserTest(
  'engine expose/subscribe mirrors initial and synchronous values and forbids writes',
  async (page) => {
    await preparePage(page, { owner: { value: 1 }, subscriber: { mirror: 0 } });
    const result = await page.evaluate(async () => {
      const engine = await import('/engine/core.js');
      const addAnchor = (id) => {
        const anchor = document.createElement('script');
        anchor.setAttribute('mount-dot', `mount-dot-${id}`);
        document.body.append(anchor);
      };
      addAnchor('owner');
      const owner = engine.mount(
        { template: () => '<div></div>', handlers: { state: { value: () => {} } } },
        { id: 'owner', expose: ['value'] },
      );
      addAnchor('subscriber');
      const subscriber = engine.mount(
        {
          template: (state) => `<div>${state.mirror}</div>`,
          handlers: {
            state: {
              mirror: (part, value) => {
                part.private.seen ??= [];
                part.private.seen.push(value);
              },
            },
          },
        },
        { id: 'subscriber', subscribe: { mirror: 'owner.value' } },
      );
      const initial = subscriber.state.mirror;
      owner.set('value', 2);
      const afterSet = subscriber.state.mirror;
      let writeError = '';
      try {
        subscriber.set('mirror', 3);
      } catch (error) {
        writeError = error.message;
      }
      return { initial, afterSet, seen: subscriber.private.seen, writeError };
    });
    assert.deepEqual(result, {
      initial: 1,
      afterSet: 2,
      seen: [2],
      writeError: 'Cannot set mirror field "mirror" in part subscriber',
    });
  },
);

browserTest('engine warns for unknown owners and missing state handlers', async (page) => {
  const warnings = [];
  page.on('console', (message) => {
    if (message.type() === 'warning') warnings.push(message.text());
  });
  await preparePage(page, {});
  await page.evaluate(async () => {
    const { mount } = await import('/engine/core.js');
    for (const [id, handlers, subscribe] of [
      ['missing-handler', { state: {} }, { mirror: 'unknown.value' }],
      ['unknown-owner', { state: { mirror: () => {} } }, { mirror: 'unknown.value' }],
    ]) {
      const anchor = document.createElement('script');
      anchor.setAttribute('mount-dot', `mount-dot-${id}`);
      document.body.append(anchor);
      mount({ template: () => '<div></div>', handlers }, { id, subscribe });
    }
  });
  assert.ok(warnings.some((value) => value.includes('has no state handler')));
  assert.ok(warnings.some((value) => value.includes('is not registered')));
});

browserTest(
  'engine destroy releases listeners, subscriptions, owner paths, root, and id',
  async (page) => {
    await preparePage(page, { owner: { value: 1 }, subscriber: { mirror: 0, clicks: 0 } });
    const result = await page.evaluate(async () => {
      const engine = await import('/engine/core.js');
      const addAnchor = (id) => {
        const anchor = document.createElement('script');
        anchor.setAttribute('mount-dot', `mount-dot-${id}`);
        document.body.append(anchor);
      };
      const ownerModule = {
        template: () => '<div></div>',
        handlers: { state: { value: () => {} } },
      };
      addAnchor('owner');
      const owner = engine.mount(ownerModule, { id: 'owner', expose: ['value'] });
      addAnchor('subscriber');
      const subscriber = engine.mount(
        {
          template: () => '<button data-action="click">click</button>',
          handlers: {
            events: {
              'click [data-action="click"]': (part) => part.set('clicks', part.state.clicks + 1),
            },
            state: {
              clicks: () => {},
              mirror: (part, value) => (part.private.removed = value),
            },
          },
        },
        { id: 'subscriber', subscribe: { mirror: 'owner.value' } },
      );
      const detachedRoot = subscriber.root;
      engine.destroy(subscriber);
      detachedRoot.click();
      owner.set('value', 2);
      addAnchor('subscriber');
      const remounted = engine.mount(
        { template: () => '<div></div>', handlers: { state: {} } },
        { id: 'subscriber' },
      );
      engine.destroy(owner);
      addAnchor('owner');
      const ownerAgain = engine.mount(ownerModule, { id: 'owner', expose: ['value'] });
      return {
        detached: !detachedRoot.isConnected,
        clicks: subscriber.state.clicks,
        mirrorAfterSubscriberDestroy: subscriber.state.mirror,
        remountedConnected: remounted.root.isConnected,
        ownerAgainConnected: ownerAgain.root.isConnected,
      };
    });
    assert.deepEqual(result, {
      detached: true,
      clicks: 0,
      mirrorAfterSubscriberDestroy: 1,
      remountedConnected: true,
      ownerAgainConnected: true,
    });
  },
);

browserTest('engine owner destroy notifies a live mirror with undefined', async (page) => {
  await preparePage(page, { owner: { value: 7 }, subscriber: {} });
  const result = await page.evaluate(async () => {
    const engine = await import('/engine/core.js');
    const addAnchor = (id) => {
      const anchor = document.createElement('script');
      anchor.setAttribute('mount-dot', `mount-dot-${id}`);
      document.body.append(anchor);
    };
    addAnchor('owner');
    const owner = engine.mount(
      { template: () => '<div></div>', handlers: { state: {} } },
      { id: 'owner', expose: ['value'] },
    );
    addAnchor('subscriber');
    const subscriber = engine.mount(
      {
        template: () => '<div></div>',
        handlers: { state: { mirror: (part, value) => (part.private.notified = value) } },
      },
      { id: 'subscriber', subscribe: { mirror: 'owner.value' } },
    );
    engine.destroy(owner);
    return {
      hasMirror: Object.hasOwn(subscriber.state, 'mirror'),
      mirror: subscriber.state.mirror ?? 'undefined',
      notified: subscriber.private.notified ?? 'undefined',
    };
  });
  assert.deepEqual(result, { hasMirror: true, mirror: 'undefined', notified: 'undefined' });
});

browserTest('engine repeated destroy and set-after-destroy warn and no-op', async (page) => {
  const warnings = [];
  page.on('console', (message) => {
    if (message.type() === 'warning') warnings.push(message.text());
  });
  await mountCustomPart(page, {
    id: 'dead',
    state: { value: 1 },
    source: `({ template: () => '<div></div>', handlers: { state: { value: () => {} } } })`,
  });
  const state = await page.evaluate(() => {
    const { engine, instance } = window.__VIDIUM_TEST__;
    engine.destroy(instance);
    engine.destroy(instance);
    instance.set('value', 2);
    return instance.state;
  });
  assert.deepEqual(state, { value: 1 });
  assert.ok(warnings.some((value) => value.includes('destroy called twice')));
  assert.ok(warnings.some((value) => value.includes('set called after destroy')));
});

browserTest('engine logs onDestroy errors and completes teardown', async (page) => {
  const errors = [];
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await mountCustomPart(page, {
    id: 'destroy-error',
    source: `({
      template: () => '<div></div>',
      handlers: { state: {}, onDestroy: () => { throw new Error('destroy exploded'); } },
    })`,
  });
  const connected = await page.evaluate(() => {
    const { engine, instance } = window.__VIDIUM_TEST__;
    engine.destroy(instance);
    return instance.root.isConnected;
  });
  assert.equal(connected, false);
  assert.ok(errors.some((value) => value.includes('destroy exploded')));
});

browserTest(
  'feed page reorders channels, disables pending controls, and reports failure',
  async (page) => {
    let releaseSuccess;
    await page.route('**/api/channel/reorder', async (route) => {
      const body = route.request().postDataJSON();
      if (body.channelId === 3 && body.direction === 'up') {
        await new Promise((resolve) => {
          releaseSuccess = resolve;
        });
        await route.fulfill({ status: 200, json: { ok: true, moved: true } });
        return;
      }
      await route.fulfill({ status: 500, json: { ok: false, error: 'failed' } });
    });
    await mountRealPart(page, {
      partName: 'feed-page',
      id: 'feed-page',
      state: feedPageState(),
    });

    await page
      .locator('[data-channel-id="3"] [data-action="move-channel"][data-direction="up"]')
      .click();
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['feed-page'].state.movingChannelId === 3,
    );
    assert.equal(await page.locator('[data-channel-id="3"] input').isDisabled(), true);
    releaseSuccess();
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['feed-page'].state.movingChannelId === 0,
    );

    const success = await page.evaluate(() => ({
      stateIds: window.__VIDIUM_TEST__.instances['feed-page'].state.channels.map((item) => item.id),
      domIds: [
        ...document.querySelectorAll('[data-ref="sidebarChannels"] > [data-channel-id]'),
      ].map((node) => Number(node.dataset.channelId)),
    }));
    assert.deepEqual(success, { stateIds: [1, 3, 2], domIds: [3, 2] });
    assert.equal(await page.locator('[data-channel-id="3"] input').isEnabled(), true);

    await page
      .locator('[data-channel-id="3"] [data-action="move-channel"][data-direction="down"]')
      .click();
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['feed-page'].state.movingChannelId === 0,
    );
    assert.equal(await page.locator('[data-ref="actionError"]').textContent(), 'Action failed');
    assert.equal(await page.locator('[data-ref="actionError"]').isVisible(), true);
  },
);

browserTest(
  'feed page reorders and deletes tags with confirmation and failure handling',
  async (page) => {
    let reorderCalls = 0;
    await page.route('**/api/tag/reorder', async (route) => {
      reorderCalls += 1;
      await route.fulfill(
        reorderCalls === 1
          ? { status: 200, json: { ok: true, moved: true } }
          : { status: 500, json: { ok: false, error: 'failed' } },
      );
    });
    await page.route('**/api/tag/delete', (route) =>
      route.fulfill({ status: 200, json: { ok: true, deleted: true, tag: 'news' } }),
    );
    await mountRealPart(page, {
      partName: 'feed-page',
      id: 'feed-page',
      state: feedPageState({ sidebarMode: 'tags' }),
    });

    await page.locator('[data-tag="tech"] [data-action="move-tag"][data-direction="up"]').click();
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['feed-page'].state.movingTag === '',
    );
    assert.deepEqual(
      await page.evaluate(() =>
        window.__VIDIUM_TEST__.instances['feed-page'].state.tags.map((item) => item.tag),
      ),
      ['tech', 'news'],
    );

    await page.locator('[data-tag="tech"] [data-action="move-tag"][data-direction="down"]').click();
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['feed-page'].state.movingTag === '',
    );
    assert.equal((await partState(page, 'feed-page')).actionError, 'Action failed');

    page.once('dialog', (dialog) => dialog.dismiss());
    await page.locator('[data-tag="news"] [data-action="delete-tag"]').click();
    assert.equal((await partState(page, 'feed-page')).tags.length, 2);

    page.once('dialog', (dialog) => dialog.accept());
    await page.locator('[data-tag="news"] [data-action="delete-tag"]').click();
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['feed-page'].state.tags.length === 1,
    );
    assert.equal(await page.locator('[data-tag="news"]').count(), 0);
  },
);

browserTest(
  'feed page patches display name and toggles save controls around the request',
  async (page) => {
    let release;
    await page.route('**/api/channel/display-name', async (route) => {
      await new Promise((resolve) => {
        release = resolve;
      });
      await route.fulfill({ status: 200, json: { ok: true, saved: true } });
    });
    await mountRealPart(page, {
      partName: 'feed-page',
      id: 'feed-page',
      state: feedPageState({ activeChannelId: 2 }),
    });
    const form = page.locator('[data-channel-id="2"] form');
    await form.locator('input[name="displayName"]').fill('Renamed');
    await form.evaluate((node) => node.requestSubmit());
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['feed-page'].state.savingChannelNameId === 2,
    );
    assert.equal(await form.locator('input').isDisabled(), true);
    release();
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['feed-page'].state.savingChannelNameId === 0,
    );

    const state = await partState(page, 'feed-page');
    assert.equal(state.channels.find((item) => item.id === 2).displayName, 'Renamed');
    assert.equal(await page.locator('[data-channel-id="2"] a').textContent(), 'Renamed');
    assert.equal(await page.locator('[data-ref="title"]').textContent(), 'Renamed');
  },
);

browserTest(
  'feed page document listener closes the sidebar and is removed on destroy',
  async (page) => {
    const warnings = [];
    page.on('console', (message) => {
      if (message.type() === 'warning') warnings.push(message.text());
    });
    await mountRealPart(page, {
      partName: 'feed-page',
      id: 'feed-page',
      state: feedPageState(),
    });
    await page.locator('[data-action="toggle-sidebar"]').click();
    assert.equal((await partState(page, 'feed-page')).sidebarOpen, true);
    await page.evaluate(() =>
      document.body.dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    assert.equal((await partState(page, 'feed-page')).sidebarOpen, false);

    await destroyPart(page, 'feed-page');
    await page.evaluate(() => {
      const part = window.__VIDIUM_TEST__.instances['feed-page'];
      part.state.sidebarOpen = true;
      document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    assert.equal((await partState(page, 'feed-page')).sidebarOpen, true);
    assert.equal(warnings.length, 0);
  },
);

browserTest(
  'nav controls handle added, exists, and error responses and reset successful forms',
  async (page) => {
    await page.route('**/api/channel', async (route) => {
      const { url } = route.request().postDataJSON();
      if (url.endsWith('/added')) {
        await route.fulfill({ status: 200, json: { ok: true, status: 'added' } });
      } else if (url.endsWith('/exists')) {
        await route.fulfill({ status: 200, json: { ok: true, status: 'exists' } });
      } else {
        await route.fulfill({ status: 400, json: { ok: false, error: 'Channel rejected' } });
      }
    });
    await page.route('**/api/video', async (route) => {
      const { url } = route.request().postDataJSON();
      if (url.endsWith('/added')) {
        await route.fulfill({ status: 202, json: { ok: true, status: 'queued', jobId: 42 } });
      } else if (url.endsWith('/exists')) {
        await route.fulfill({ status: 200, json: { ok: true, status: 'exists' } });
      } else {
        await route.fulfill({ status: 500, json: { ok: false } });
      }
    });
    await page.route('**/api/admin/video/job/42', (route) =>
      route.fulfill({ json: { ok: true, status: 'done', result: 'added' } }),
    );
    await mountRealPart(page, {
      partName: 'nav-controls',
      id: 'nav-controls',
      state: navState(),
    });

    await page.locator('[data-ref="summary"]').click();
    await page.locator('[data-ref="channelDetails"] > summary').click();
    await page.locator('[data-ref="videoDetails"] > summary').click();

    const channelForm = page.locator('[data-action="add-channel"]');
    await channelForm.locator('[name="url"]').fill('https://example.test/added');
    await channelForm.locator('[name="displayName"]').fill('Alpha');
    await channelForm.evaluate((node) => node.requestSubmit());
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['nav-controls'].state.channelMsg === 'Channel added',
    );
    assert.equal(await channelForm.locator('[name="url"]').inputValue(), '');
    assert.match(await page.locator('[data-ref="channelMsg"]').getAttribute('class'), /ok/);

    await page.locator('[data-ref="channelDetails"] > summary').click();
    await channelForm.locator('[name="url"]').fill('https://example.test/exists');
    await channelForm.evaluate((node) => node.requestSubmit());
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['nav-controls'].state.channelMsg === 'Channel exists',
    );
    assert.match(await page.locator('[data-ref="channelMsg"]').getAttribute('class'), /warn/);

    await page.locator('[data-ref="channelDetails"] > summary').click();
    await channelForm.locator('[name="url"]').fill('https://example.test/error');
    await channelForm.evaluate((node) => node.requestSubmit());
    await page.waitForFunction(
      () =>
        window.__VIDIUM_TEST__.instances['nav-controls'].state.channelMsg === 'Channel rejected',
    );
    assert.match(await page.locator('[data-ref="channelMsg"]').getAttribute('class'), /error/);

    const videoForm = page.locator('[data-action="add-video"]');
    await videoForm.locator('[name="url"]').fill('https://example.test/added');
    await videoForm.evaluate((node) => node.requestSubmit());
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['nav-controls'].state.videoMsg === 'Video added',
    );
    assert.equal(await videoForm.locator('[name="url"]').inputValue(), '');
    assert.equal(await page.locator('[data-ref="videoMsg"]').isVisible(), true);
    await videoForm.locator('[name="url"]').fill('https://example.test/exists');
    await videoForm.evaluate((node) => node.requestSubmit());
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['nav-controls'].state.videoMsg === 'Video exists',
    );

    await videoForm.locator('[name="url"]').fill('https://example.test/error');
    await videoForm.evaluate((node) => node.requestSubmit());
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['nav-controls'].state.videoMsg === 'Video error',
    );
  },
);

async function queuedVideoForm(page) {
  await page.clock.install({ time: new Date('2026-08-16T12:00:00Z') });
  await page.route('**/api/video', (route) =>
    route.fulfill({ status: 202, json: { ok: true, status: 'queued', jobId: 42 } }),
  );
  await mountRealPart(page, { partName: 'nav-controls', id: 'nav-controls', state: navState() });
  await page.locator('[data-ref="summary"]').click();
  await page.locator('[data-ref="videoDetails"] > summary').click();
  const form = page.locator('[data-action="add-video"]');
  await form.locator('input').fill('https://youtu.be/abcdefghijk');
  return async () => {
    await form.evaluate((node) => node.requestSubmit());
    await page.getByText(navState().videoQueued).waitFor();
    assert.equal(await form.locator('button').isDisabled(), true);
  };
}

browserTest(
  'video polling handles processing, retry, exists, failure and removed jobs',
  async (page) => {
    const state = navState();
    const responses = [
      { status: 'processing' },
      { status: 'pending' },
      { status: 'done', result: 'exists' },
      { status: 'failed', error: 'metadata_failed' },
      null,
    ];
    let polls = 0;
    await page.route('**/api/admin/video/job/42', (route) => {
      const job = responses[polls++];
      return route.fulfill({
        status: job ? 200 : 404,
        json: job ? { ok: true, ...job } : { error: 'not found' },
      });
    });
    const send = await queuedVideoForm(page);
    await send();
    for (const message of [
      state.videoProcessing,
      state.videoQueued,
      state.videoExists,
      state.videoFailed,
      state.videoMissing,
    ]) {
      await page.clock.runFor(2000);
      await page.getByText(message).waitFor();
      if ([state.videoProcessing, state.videoQueued].includes(message)) continue;
      assert.equal(await page.locator('[data-ref="videoSubmit"]').isEnabled(), true);
      const count = polls;
      await page.clock.runFor(6000);
      assert.equal(polls, count);
      if (message !== state.videoMissing) await send();
    }
    assert.equal(polls, 5);
  },
);

browserTest(
  'closing video controls, pagehide and destroy cancel timers and in-flight polling',
  async (page) => {
    const send = await queuedVideoForm(page);
    await page.evaluate(() => {
      const original = window.fetch;
      window.polls = [];
      window.fetch = (url, opts) => {
        if (!String(url).includes('/api/admin/video/job/')) return original(url, opts);
        return new Promise((resolve) => window.polls.push({ signal: opts.signal, resolve }));
      };
    });
    await send();
    await page.locator('[data-ref="videoDetails"] > summary').click();
    await page.clock.runFor(5000);
    assert.equal(await page.evaluate(() => window.polls.length), 0);
    await page.locator('[data-ref="videoDetails"] > summary').click();
    await send();
    await page.clock.runFor(6000);
    await page.keyboard.press('Escape');
    assert.deepEqual(await page.evaluate(() => window.polls.map((p) => p.signal.aborted)), [true]);
    await page.locator('[data-ref="summary"]').click();
    await send();
    await page.evaluate(() =>
      window.polls[0].resolve(Response.json({ ok: true, status: 'done', result: 'added' })),
    );
    assert.equal((await partState(page, 'nav-controls')).videoPending, true);
    await page.clock.runFor(2000);
    await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
    await send();
    await page.clock.runFor(2000);
    await destroyPart(page, 'nav-controls');
    assert.deepEqual(await page.evaluate(() => window.polls.map((p) => p.signal.aborted)), [
      true,
      true,
      true,
    ]);
  },
);

browserTest('nav dropdown follows summary, outside click, and Escape', async (page) => {
  await mountRealPart(page, {
    partName: 'nav-controls',
    id: 'nav-controls',
    state: navState(),
  });
  await page.locator('[data-ref="summary"]').click();
  await page.waitForFunction(
    () => window.__VIDIUM_TEST__.instances['nav-controls'].state.dropdownOpen,
  );
  assert.equal(await page.locator('[data-ref="summary"]').getAttribute('aria-expanded'), 'true');

  await page.evaluate(() =>
    document.body.dispatchEvent(new MouseEvent('click', { bubbles: true })),
  );
  assert.equal((await partState(page, 'nav-controls')).dropdownOpen, false);

  await page.locator('[data-ref="summary"]').click();
  await page.keyboard.press('Escape');
  assert.equal((await partState(page, 'nav-controls')).dropdownOpen, false);
});

browserTest('nav logout clears the local queue and survives storage exceptions', async (page) => {
  await mountRealPart(page, {
    partName: 'nav-controls',
    id: 'nav-controls',
    state: navState(),
  });
  await page.evaluate(() => {
    localStorage.setItem('vidium:media-queue:v1', '[]');
    document.addEventListener('submit', (event) => event.preventDefault(), { once: true });
    document
      .querySelector('[data-action="logout"]')
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
  });
  assert.equal(await page.evaluate(() => localStorage.getItem('vidium:media-queue:v1')), null);

  await page.evaluate(() => {
    const part = window.__VIDIUM_TEST__.instances['nav-controls'];
    part.state.loggingOut = false;
    localStorage.setItem('vidium:media-queue:v1', '[]');
    window.__removeAttempts = 0;
    document.addEventListener('submit', (event) => event.preventDefault(), { once: true });
    Object.defineProperty(Storage.prototype, 'removeItem', {
      configurable: true,
      value() {
        window.__removeAttempts += 1;
        throw new DOMException('denied');
      },
    });
    document
      .querySelector('[data-action="logout"]')
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
  });
  assert.equal((await partState(page, 'nav-controls')).loggingOut, true);
  assert.equal(await page.evaluate(() => window.__removeAttempts), 1);
});

browserTest(
  'feed card pager loads pages, pushes history, handles popstate, and rerenders pagination',
  async (page) => {
    await page.route('**/api/feed/cards?*', async (route) => {
      const url = new URL(route.request().url());
      const requestedPage = Number(url.searchParams.get('page'));
      await route.fulfill({
        status: 200,
        json: {
          ok: true,
          cards: [
            card({
              uid: requestedPage === 1 ? UID_ONE : UID_TWO,
              title: `Page ${requestedPage}`,
            }),
          ],
          page: requestedPage,
          pageSize: 1,
          pageCount: 3,
          total: 3,
        },
      });
    });
    await mountRealPart(page, {
      partName: 'feed-card-pager',
      id: 'feed-card-pager',
      state: feedPagerState({ pageSize: 1, pageCount: 3, total: 3 }),
    });
    assert.equal(
      await page.locator('.feed-pager-controls [data-action="refresh-cards"]').count(),
      0,
    );

    await page.locator('.feed-pager-page[data-page="2"]').click();
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['feed-card-pager'].state.page === 2,
    );
    assert.equal(new URL(page.url()).searchParams.get('page'), '2');
    assert.equal(await page.locator('.card-title-text').textContent(), 'Page 2');
    assert.equal(await page.locator('[data-ref="status"]').textContent(), '2-2 of 3');
    assert.match(
      await page.locator('.feed-pager-page[data-page="2"]').getAttribute('class'),
      /active/,
    );

    await page.goBack();
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['feed-card-pager'].state.page === 1,
    );
    assert.equal(new URL(page.url()).searchParams.has('page'), false);
    assert.equal(await page.locator('.card-title-text').textContent(), 'Page 1');
  },
);

browserTest(
  'channel pager aborts a pending request on Back and preserves Forward history',
  async (page) => {
    const second = Promise.withResolvers();
    await page.route('**/api/feed/cards?*', async (route) => {
      const params = new URL(route.request().url()).searchParams;
      const requestedPage = Number(params.get('page'));
      if (requestedPage === 2) {
        await second.promise;
      }
      await route
        .fulfill({
          status: 200,
          json: {
            ok: true,
            cards: [
              card({
                uid: requestedPage === 2 ? UID_ONE : UID_TWO,
                title: `Page ${requestedPage}`,
              }),
            ],
            page: requestedPage,
            pageSize: 1,
            pageCount: 3,
            total: 3,
          },
        })
        .catch(() => {});
    });
    await mountRealPart(page, {
      partName: 'feed-card-pager',
      id: 'channel-card-pager-2',
      state: feedPagerState({
        activeChannelId: 2,
        activeTag: '',
        pageSize: 1,
        pageCount: 3,
        total: 3,
      }),
    });
    await page.evaluate(() => {
      const nativeFetch = window.fetch;
      window.__abortCount = 0;
      window.fetch = (...args) => {
        args[1]?.signal?.addEventListener('abort', () => {
          window.__abortCount += 1;
        });
        return nativeFetch(...args);
      };
      history.pushState({}, '', '/channel/2?page=3');
      history.pushState({}, '', '/channel/2');
    });
    const started = page.waitForRequest('**/api/feed/cards?*');
    await page.locator('.feed-pager-page[data-page="2"]').click();
    const params = new URL((await started).url()).searchParams;
    assert.equal(params.get('channelId'), '2');
    assert.equal(params.has('tag'), false);
    await page.goBack();
    await page.waitForFunction(() => window.__abortCount === 1);
    second.resolve();
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['channel-card-pager-2'].state.page === 3,
    );
    assert.match(page.url(), /\/channel\/2\?page=3$/);
    assert.equal(await page.locator('.card-title-text').textContent(), 'Page 3');
    assert.equal(await page.locator('.feed-pager-nav').last().isDisabled(), true);

    await page.goForward();
    assert.match(page.url(), /\/channel\/2$/);
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['channel-card-pager-2'].state.page === 1,
    );
    assert.equal(await page.locator('.card-title-text').textContent(), 'Page 1');
    assert.equal(await page.locator('.feed-pager-nav').first().isDisabled(), true);
  },
);

browserTest('feed card pager exposes error state for HTTP and JSON failures', async (page) => {
  let calls = 0;
  await page.route('**/api/feed/cards?*', async (route) => {
    calls += 1;
    if (calls === 1) {
      await route.fulfill({ status: 500, json: { ok: false, error: 'failed' } });
    } else {
      await route.fulfill({ status: 200, body: '{invalid json', contentType: 'application/json' });
    }
  });
  await mountRealPart(page, {
    partName: 'feed-card-pager',
    id: 'feed-card-pager',
    state: feedPagerState({ pageSize: 1, pageCount: 3, total: 3 }),
  });

  await page.locator('.feed-pager-page[data-page="2"]').click();
  await page.waitForFunction(
    () => window.__VIDIUM_TEST__.instances['feed-card-pager'].state.error === 'Failed to load page',
  );
  assert.equal(await page.locator('[data-ref="message"]').textContent(), 'Failed to load page');

  await page.locator('.feed-pager-page[data-page="2"]').click();
  await page.waitForFunction(
    () => window.__VIDIUM_TEST__.instances['feed-card-pager'].state.loading === false,
  );
  assert.equal(calls, 2);
  assert.equal((await partState(page, 'feed-card-pager')).error, 'Failed to load page');
});

browserTest('feed card download patches the card, local queue, and polling ids', async (page) => {
  await page.clock.install({ time: new Date('2026-08-16T12:00:00Z') });
  await page.evaluate(
    ([key, first, second]) => {
      localStorage.setItem(
        key,
        JSON.stringify([
          { uid: second, type: 'video', addedAt: 20, title: ' Newest ' },
          { uid: second, type: 'video', addedAt: 10, title: 'Older' },
          { uid: first, type: 'audio' },
          { uid: [first], type: 'audio' },
          { uid: first, type: 'bad' },
          null,
        ]),
      );
    },
    [queueKey, UID_ONE, UID_TWO],
  );
  await page.route('**/api/download', (route) =>
    route.fulfill({ status: 200, json: { ok: true, status: 'queued' } }),
  );
  await mountRealPart(page, {
    partName: 'feed-card-pager',
    id: 'feed-card-pager',
    state: feedPagerState(),
  });
  await page.evaluate(() => {
    window.__queueEvents = 0;
    addEventListener('vidium:media-queue-item-added', () => {
      window.__queueEvents += 1;
    });
  });

  await page.locator(`[data-action="download"][data-id="${UID_ONE}"][data-type="video"]`).click();
  await page.waitForFunction(() =>
    window.__VIDIUM_TEST__.instances['feed-card-pager'].state.pollingIds.includes(
      'video_uid_0000001',
    ),
  );
  const result = await page.evaluate(() => ({
    state: window.__VIDIUM_TEST__.instances['feed-card-pager'].state,
    stored: JSON.parse(localStorage.getItem('vidium:media-queue:v1')),
    events: window.__queueEvents,
  }));
  assert.equal(result.state.cards[0].videoStatus, 'queued');
  assert.deepEqual(result.state.pollingIds, [UID_ONE]);
  assert.equal(result.state.localQueueItems[0].uid, UID_ONE);
  assert.equal(result.stored[0].status, 'queued');
  assert.deepEqual(result.stored.slice(1), [
    { uid: UID_TWO, type: 'video', addedAt: 20, title: 'Newest', status: 'none' },
    { uid: UID_ONE, type: 'audio', addedAt: 0, title: UID_ONE, status: 'none' },
  ]);
  assert.equal(result.events, 1);
  assert.equal(await page.locator(`[data-id="${UID_ONE}"] .btn-queued`).textContent(), 'Queued ↑');
});

browserTest('queued video and audio can be promoted until downloading starts', async (page) => {
  const requests = [];
  const status = { video: 'queued', audio: 'queued' };
  await page.route('**/api/status?*', (route) => route.fulfill({ json: { [UID_ONE]: status } }));
  await page.route('**/api/download', (route) => {
    const request = route.request();
    const body = request.postDataJSON();
    requests.push([request.method(), body]);
    status[body.type] = 'downloading';
    return route.fulfill({ json: { ok: true, status: 'downloading' } });
  });
  await mountRealPart(page, {
    partName: 'feed-card-pager',
    id: 'feed-card-pager',
    state: feedPagerState({ cards: [card({ videoStatus: 'queued', audioStatus: 'queued' })] }),
  });
  for (const type of ['video', 'audio']) {
    const title = `Raise ${type} download priority`;
    const button = page.getByRole('button', { name: `Queued: ${title}` });
    assert.equal(await button.getAttribute('title'), title);
    await button.click();
    const pending = page.locator(`span.btn-pending[data-type="${type}"]`);
    await pending.waitFor();
    assert.equal(await pending.getAttribute('data-action'), null);
    assert.equal(await button.count(), 0);
  }
  assert.deepEqual(requests, [
    ['POST', { uid: UID_ONE, type: 'video' }],
    ['POST', { uid: UID_ONE, type: 'audio' }],
  ]);
});

browserTest(
  'feed polling follows retries to ready and replaces only the affected card',
  async (page) => {
    await page.clock.install({ time: new Date('2026-08-16T12:00:00Z') });
    const statuses = ['downloading', 'queued', 'downloading', 'ready'];
    let poll = 0;
    await page.route('**/api/status?*', (route) =>
      route.fulfill({
        status: 200,
        json: {
          [UID_ONE]: { video: statuses[poll++], audio: 'none' },
        },
      }),
    );
    await mountRealPart(page, {
      partName: 'feed-card-pager',
      id: 'feed-card-pager',
      state: feedPagerState({
        cards: [
          card({
            videoStatus: 'queued',
            title: '<b>News</b> & "updates"',
            channelName: '<em>Alpha</em>',
            date: '<b>bad</b>',
          }),
          card({ uid: UID_TWO, title: 'Second video' }),
        ],
        total: 2,
        pageSize: 2,
      }),
    });
    const checkEscaping = async () => {
      assert.equal(
        await page.locator('.card-title-text').first().textContent(),
        '<b>News</b> & "updates"',
      );
      assert.equal(await page.locator('.card-channel').first().textContent(), '<em>Alpha</em>');
      assert.deepEqual(await page.locator('.card-date').allTextContents(), [
        '<b>bad</b>',
        '15-08-2026',
      ]);
    };
    await checkEscaping();
    await page.evaluate(() => {
      window.__firstCard = document.querySelector(`[data-id="${'video_uid_0000001'}"]`);
      window.__secondCard = document.querySelector(`[data-id="${'video_uid_0000002'}"]`);
    });
    for (const [index, status] of statuses.entries()) {
      await page.clock.runFor(index === 0 ? 0 : 5000);
      await page.waitForFunction(
        (expected) =>
          window.__VIDIUM_TEST__.instances['feed-card-pager'].state.cards[0].videoStatus ===
          expected,
        status,
      );
    }
    const result = await page.evaluate(() => ({
      firstReplaced: window.__firstCard !== document.querySelector('[data-id="video_uid_0000001"]'),
      secondPreserved:
        window.__secondCard === document.querySelector('[data-id="video_uid_0000002"]'),
      pollingIds: window.__VIDIUM_TEST__.instances['feed-card-pager'].state.pollingIds,
    }));
    assert.deepEqual(result, { firstReplaced: true, secondPreserved: true, pollingIds: [] });
    await checkEscaping();
  },
);

browserTest(
  'feed polling retries transient failures and logs only once per failure streak',
  async (page) => {
    await page.clock.install({ time: new Date('2026-08-16T12:00:00Z') });
    const warnings = [];
    page.on('console', (message) => {
      if (message.type() === 'warning') warnings.push(message.text());
    });
    let calls = 0;
    await page.route('**/api/status?*', async (route) => {
      calls += 1;
      if (calls < 3) await route.fulfill({ status: 503, json: { error: 'temporary' } });
      else {
        await route.fulfill({
          status: 200,
          json: { [UID_ONE]: { video: 'ready', audio: 'none' } },
        });
      }
    });
    await mountRealPart(page, {
      partName: 'feed-card-pager',
      id: 'feed-card-pager',
      state: feedPagerState({ cards: [card({ videoStatus: 'queued' })] }),
    });

    await page.clock.runFor(0);
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['feed-card-pager'].private.pollErrorReported,
    );
    await page.clock.runFor(5000);
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['feed-card-pager'].private.pollAbort === null,
    );
    assert.equal(calls, 2);
    assert.equal(
      warnings.filter((value) => value.includes('Feed status polling failed')).length,
      1,
    );
    await page.clock.runFor(5000);
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['feed-card-pager'].state.pollingIds.length === 0,
    );
    assert.equal(calls, 3);
  },
);

browserTest(
  'feed pager destroy aborts page and polling fetches and blocks late updates',
  async (page) => {
    await page.clock.install({ time: new Date('2026-08-16T12:00:00Z') });
    let releasePage;
    let releaseStatus;
    let pageStarted = false;
    let statusStarted = false;
    await page.route('**/api/feed/cards?*', async (route) => {
      pageStarted = true;
      await new Promise((resolve) => {
        releasePage = resolve;
      });
      await route
        .fulfill({
          status: 200,
          json: {
            ok: true,
            cards: [card({ uid: UID_TWO, title: 'Late page' })],
            page: 2,
            pageSize: 1,
            pageCount: 3,
            total: 3,
          },
        })
        .catch(() => {});
    });
    await page.route('**/api/status?*', async (route) => {
      statusStarted = true;
      await new Promise((resolve) => {
        releaseStatus = resolve;
      });
      await route
        .fulfill({
          status: 200,
          json: { [UID_ONE]: { video: 'ready', audio: 'none' } },
        })
        .catch(() => {});
    });
    await mountRealPart(page, {
      partName: 'feed-card-pager',
      id: 'feed-card-pager',
      state: feedPagerState({ cards: [card({ videoStatus: 'queued' })] }),
    });
    await page.clock.runFor(0);
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['feed-card-pager'].private.pollAbort,
    );
    await page.evaluate(() => {
      history.pushState({}, '', '?page=2');
      dispatchEvent(new PopStateEvent('popstate'));
    });
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['feed-card-pager'].private.pageAbort,
    );
    assert.equal(pageStarted, true);
    assert.equal(statusStarted, true);

    await page.evaluate(() => {
      const part = window.__VIDIUM_TEST__.instances['feed-card-pager'];
      window.__pageSignal = part.private.pageAbort.signal;
      window.__pollSignal = part.private.pollAbort.signal;
    });
    await destroyPart(page, 'feed-card-pager');
    assert.deepEqual(
      await page.evaluate(() => ({
        pageAborted: window.__pageSignal.aborted,
        pollAborted: window.__pollSignal.aborted,
      })),
      { pageAborted: true, pollAborted: true },
    );
    releasePage();
    releaseStatus();
    await page.clock.runFor(15000);
    const state = await partState(page, 'feed-card-pager');
    assert.equal(state.page, 1);
    assert.equal(state.cards[0].videoStatus, 'queued');
    assert.equal(await page.locator('.feed-card-pager').count(), 0);
  },
);

browserTest(
  'admin channel flags keep backing channels and pending DOM in sync on success and failure',
  async (page) => {
    let releaseAuto;
    await page.route('**/api/channel/auto-download', async (route) => {
      await new Promise((resolve) => {
        releaseAuto = resolve;
      });
      await route.fulfill({ status: 200, json: { ok: true } });
    });
    await page.route('**/api/channel/guest-visible', (route) =>
      route.fulfill({ status: 500, json: { ok: false, error: 'Guest flag failed' } }),
    );
    await page.route('**/api/channel/rss-enabled', (route) =>
      route.fulfill({ status: 200, json: { ok: true } }),
    );
    const alerts = [];
    page.on('dialog', async (dialog) => {
      alerts.push(dialog.message());
      await dialog.accept();
    });
    await mountAdmin(page);

    const autoVideo = page.locator(
      '[data-action="admin-channel-auto-download"][data-media-type="video"]',
    );
    await autoVideo.click();
    await page.waitForFunction(
      () =>
        window.__VIDIUM_TEST__.instances['admin-page'].state.pendingChannelAutoDownloadKey ===
        '2:video',
    );
    assert.equal((await partState(page, 'admin-page')).channels[0].autoDownloadVideo, true);
    assert.equal(await autoVideo.isDisabled(), true);
    releaseAuto();
    await page.waitForFunction(
      () =>
        window.__VIDIUM_TEST__.instances['admin-page'].state.pendingChannelAutoDownloadKey === '',
    );
    assert.equal(await autoVideo.isEnabled(), true);
    assert.equal(await autoVideo.isChecked(), true);

    const guest = page.locator('[data-action="admin-channel-guest-visible"]');
    await guest.click();
    await page.waitForFunction(
      () =>
        window.__VIDIUM_TEST__.instances['admin-page'].state.errorMessage === 'Guest flag failed',
    );
    assert.equal((await partState(page, 'admin-page')).channels[0].guestVisible, false);
    assert.equal(await guest.isChecked(), false);
    assert.deepEqual(alerts, ['Guest flag failed']);

    const rss = page.locator('[data-action="admin-channel-rss"]');
    await rss.click();
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['admin-page'].state.pendingChannelRssId === 0,
    );
    assert.equal((await partState(page, 'admin-page')).channels[0].rssEnabled, false);
    assert.equal(await rss.isChecked(), false);
  },
);

browserTest('built admin page isolates worker requests, errors and retries', async (page, t) => {
  const out = await mkdtemp(join(tmpdir(), 'vidium-admin-assets-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  execFileSync(process.execPath, ['scripts/prepare-static.ts', '--out', out]);
  const manifest = join(out, 'asset-manifest.json');
  const assets = Object.values(JSON.parse(await readFile(manifest, 'utf8')));
  assert.ok(!assets.some((path) => path.includes('baker') || path.endsWith('.ts')));
  const proxyStatus = join(out, 'proxy.json');
  await writeFile(proxyStatus, JSON.stringify({ ok: true, checkedAt: new Date().toISOString() }));
  const h = await createHttpHarness('admin-browser', {
    YTDLP_PROXY: 'http://proxy.invalid',
    PROXY_STATUS_PATH: proxyStatus,
  });
  t.after(() => h.close());
  const { loadAssetManifest } = await import('../../src/lib/assets.ts');
  loadAssetManifest(manifest);
  const cookie = h.sessionCookie(h.seedUser({ role: 'admin' })).header;
  const channel = h.seedChannel();
  const html = await h.readHtml(await h.noOrigin('/admin', { cookie }));
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  await page.addInitScript(() => delete Navigator.prototype.serviceWorker);
  await page.route('**/*', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/admin') return route.fulfill({ contentType: 'text/html', body: html });
    if (assets.includes(path)) return route.fulfill({ path: join(out, path) });
    return route.fulfill({ status: 204 });
  });
  const requests = [];
  const pending = Promise.withResolvers();
  await page.route('**/api/admin/worker-limits', async (route) => {
    const method = route.request().method();
    requests.push(method);
    if (method === 'POST') {
      await pending.promise;
      return route.fulfill({ json: { ok: false } });
    }
    return route.fulfill({
      json: {
        ok: true,
        limits: { media_slots: 3, thumbnail_slots: 0, ytdlp_limit: 4 },
        processing: { catalog: 0, media: 2, thumbnail: 1 },
      },
    });
  });
  await page.goto(`${harness.origin}/admin`);
  assert.deepEqual(errors, []);
  assert.deepEqual(requests, []);
  assert.equal(await page.locator('#admin-worker').count(), 1);
  assert.equal(
    await page
      .locator(
        '.admin-proxy-status + .admin-disk-status + #admin-worker + section [data-ref="shortsCleaner"]',
      )
      .count(),
    1,
  );
  await page.locator('a[href="#admin-worker"]').click();
  assert.equal(new URL(page.url()).hash, '#admin-worker');
  await page.locator('#admin-worker a').click();
  assert.equal(new URL(page.url()).hash, '#admin-contents');
  const tags = page.locator(`#admin-channel-tags-${channel.id} input[name="tags"]`);
  await tags.fill('unsaved');
  const tables = await page.locator('.admin-page table').elementHandles();
  assert.ok(tables.length);
  const media = page.locator('[data-ref="media_slots"]');
  await media.selectOption('0');
  await page.locator('[data-action="worker-save"]').dblclick();
  assert.equal(await media.isDisabled(), true);
  pending.resolve();
  const error = page.locator('#admin-worker [role="alert"]');
  await error.filter({ hasText: 'Action failed' }).waitFor();
  assert.equal(await media.inputValue(), '0');
  await page.locator('[data-action="worker-refresh"]').click();
  await page
    .locator('[data-ref="workerSummary"]')
    .filter({ hasText: 'Thumbnails 0 (paused)' })
    .waitFor();
  assert.equal(await media.inputValue(), '3');
  assert.equal(await error.textContent(), '');
  assert.deepEqual(requests, ['POST', 'GET']);
  assert.equal(await tags.inputValue(), 'unsaved');
  for (const table of tables) assert.ok(await table.evaluate((el) => el.isConnected));
  assert.deepEqual(errors, []);
});

browserTest('admin worker aborts on destroy and can refresh after remount', async (page) => {
  await mountAdmin(page);
  await page.evaluate(() => {
    const originalFetch = window.fetch;
    window.fetch = (_url, { signal }) => {
      window.fetch = originalFetch;
      window.workerSignal = signal;
      return new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason)),
      );
    };
  });
  await page.locator('[data-action="worker-refresh"]').click();
  await destroyPart(page, 'admin-page');
  assert.equal(await page.evaluate(() => window.workerSignal.aborted), true);
  await mountRealPart(page, { partName: 'admin-page', id: 'admin-page' });
  assert.equal(await page.locator('#admin-worker').count(), 1);
  await page.route('**/api/admin/worker-limits', (route) =>
    route.fulfill({
      json: {
        ok: true,
        limits: { media_slots: 3, thumbnail_slots: 1, ytdlp_limit: 2 },
        processing: { catalog: 0, media: 2, thumbnail: 0 },
      },
    }),
  );
  await page.locator('[data-action="worker-refresh"]').click();
  await page
    .locator('[data-ref="workerSummary"]')
    .filter({ hasText: 'Media 3' })
    .waitFor({ timeout: 3000 });
  assert.equal(await page.locator('[data-ref="media_slots"]').inputValue(), '3');
});

browserTest(
  'worker limits show saved pauses separately from processing and restore defaults',
  async (page) => {
    const state = adminWorkerState();
    const requests = [];
    let limits = state.defaultLimits;
    await page.route('**/api/admin/worker-limits', async (route) => {
      if (route.request().method() === 'POST') {
        const submitted = route.request().postDataJSON();
        requests.push(submitted);
        limits = requests.length === 1 ? { ...submitted, ytdlp_limit: 4 } : submitted;
      }
      await route.fulfill({
        json: { ok: true, limits, processing: { catalog: 1, media: 3, thumbnail: 2 } },
      });
    });
    await mountRealPart(page, { partName: 'admin-worker', id: 'admin-worker', state });
    const summary = page.locator('[data-ref="workerSummary"]');
    const media = page.locator('[data-ref="media_slots"]');
    await media.selectOption('0');
    await page.locator('[data-ref="thumbnail_slots"]').selectOption('3');
    await page.locator('[data-ref="ytdlp_limit"]').selectOption('1');
    assert.doesNotMatch(await summary.textContent(), /paused/);
    await page.locator('[data-action="worker-save"]').click();
    await summary.filter({ hasText: 'Media 0 (paused)' }).waitFor();
    assert.equal(await page.locator('[data-ref="ytdlp_limit"]').inputValue(), '4');
    assert.match(await summary.textContent(), /yt-dlp 4/);
    assert.match(
      await summary.textContent(),
      /Jobs in progress: Catalog 1 · Media 3 · Thumbnails 2/,
    );
    await page.locator('[data-action="worker-reset"]').click();
    await page.waitForFunction(
      () => document.querySelector('[data-ref="media_slots"]').value === '1',
    );
    assert.deepEqual(requests, [
      { media_slots: 0, thumbnail_slots: 3, ytdlp_limit: 1 },
      state.defaultLimits,
    ]);
    limits = { ...limits, thumbnail_slots: 0 };
    await page.locator('[data-action="worker-refresh"]').click();
    await summary.filter({ hasText: 'Thumbnails 0 (paused)' }).waitFor();
    assert.equal(requests.length, 2);
  },
);

browserTest(
  'admin live controls restore failed saves and allow retry without losing tag edits',
  async (page) => {
    const requests = [];
    const dialogs = [];
    page.on('dialog', (dialog) => {
      dialogs.push(dialog.message());
      return dialog.accept();
    });
    for (const path of ['/api/channel/live-enabled', '/api/admin/live/settings']) {
      let fail = true;
      await page.route(`**${path}`, async (route) => {
        requests.push(route.request().postDataJSON());
        const status = fail ? 500 : 200;
        fail = false;
        await route.fulfill({ status, json: { ok: status === 200, actualHeight: 240 } });
      });
    }
    await mountAdmin(page);
    const live = page.locator('[data-action="admin-channel-live"]');
    const height = page.locator('[data-action="admin-live-height"]');
    const tags = page.locator('tr[data-channel-id="2"] input[name="tags"]');
    await tags.fill('unsaved');
    for (const enabled of [false, true]) {
      await live.click();
      await page.waitForSelector('[data-action="admin-channel-live"]:enabled');
      assert.equal(await live.isChecked(), enabled);
      await height.selectOption('480');
      await page.waitForSelector('[data-action="admin-live-height"]:enabled');
      assert.equal(await height.inputValue(), enabled ? '480' : '360');
      assert.equal(await page.locator('[data-ref="actualHeight"]').textContent(), '240p');
      assert.equal(await tags.inputValue(), 'unsaved');
    }
    assert.equal(dialogs.length, 2);
    const writes = [{ channelId: 2, enabled: true }, { maxHeight: 480 }];
    assert.deepEqual(requests, [...writes, ...writes]);
    assert.equal((await partState(page, 'admin-page')).channels[0].liveEnabled, true);
  },
);

browserTest(
  'admin cleaner switch disables while saving and restores the confirmed value on failure',
  async (page) => {
    let release;
    let requests = 0;
    await page.route('**/api/admin/shorts-cleaner', async (route) => {
      requests++;
      await new Promise((resolve) => {
        release = resolve;
      });
      await route.fulfill({ status: 500, json: { error: 'Could not save' } });
    });
    page.on('dialog', (dialog) => dialog.accept());
    await mountAdmin(page);
    const input = page.locator('[data-action="admin-shorts-cleaner"]');
    assert.equal(await input.isChecked(), false);
    await input.click();
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['admin-page'].state.shortsCleanerSaving,
    );
    assert.equal(await input.isDisabled(), true);
    assert.equal(requests, 1);
    release();
    await page.waitForFunction(
      () => !window.__VIDIUM_TEST__.instances['admin-page'].state.shortsCleanerSaving,
    );
    assert.equal(await input.isChecked(), false);
    assert.equal(await input.isEnabled(), true);
    assert.equal(requests, 1);
  },
);

browserTest(
  'admin delete and reset actions patch collections, DOM, summaries, and pending buttons',
  async (page) => {
    let releaseDelete;
    await page.route('**/api/admin/video/delete', async (route) => {
      await new Promise((resolve) => {
        releaseDelete = resolve;
      });
      await route.fulfill({ status: 200, json: { ok: true } });
    });
    await page.route('**/api/admin/video/files/delete', (route) =>
      route.fulfill({ status: 500, json: { ok: false, error: 'Files failed' } }),
    );
    await page.route('**/api/admin/job/delete', (route) =>
      route.fulfill({
        status: 200,
        json: {
          ok: true,
          resetStatus: { youtubeId: 'yt-one', statusType: 'video' },
        },
      }),
    );
    await page.route('**/api/admin/video/status/reset', (route) =>
      route.fulfill({
        status: 200,
        json: {
          ok: true,
          resetStatus: { youtubeId: 'yt-two', resetVideo: true, resetAudio: true },
        },
      }),
    );
    const alerts = [];
    page.on('dialog', async (dialog) => {
      if (dialog.type() === 'confirm') await dialog.accept();
      else {
        alerts.push(dialog.message());
        await dialog.accept();
      }
    });
    const secondProblem = {
      youtubeId: 'yt-two',
      title: 'Second problem',
      videoStatus: 'downloading',
      audioStatus: 'queued',
      readyAt: '',
      createdAt: '2026-08-15',
    };
    await mountAdmin(
      page,
      adminState({
        jobs: [
          adminState().jobs[0],
          { ...adminState().jobs[0], id: 11, youtubeId: 'yt-two', type: 'download_audio' },
        ],
        problemRows: [adminState().problemRows[0], secondProblem],
        statusSummary: [
          { status: 'none', videoCount: 0, audioCount: 0 },
          { status: 'queued', videoCount: 1, audioCount: 1 },
          { status: 'downloading', videoCount: 1, audioCount: 0 },
          { status: 'ready', videoCount: 0, audioCount: 1 },
        ],
      }),
    );

    const deleteVideo = page.locator('[data-action="admin-delete-video"]');
    await deleteVideo.click();
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['admin-page'].state.pendingAction?.action === 'video',
    );
    assert.equal(await deleteVideo.isDisabled(), true);
    assert.equal(await deleteVideo.textContent(), 'Deleting');
    releaseDelete();
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['admin-page'].state.downloadedVideos.length === 0,
    );
    assert.equal(await page.locator('[data-video-row="yt-ready"]').count(), 0);

    const deleteFilesState = adminState().downloadedVideos[0];
    await page.evaluate((row) => {
      window.__VIDIUM_TEST__.instances['admin-page'].set('downloadedVideos', [row]);
    }, deleteFilesState);
    await page.locator('[data-action="admin-delete-files"]').click();
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['admin-page'].state.errorMessage === 'Files failed',
    );
    assert.deepEqual(alerts, ['Files failed']);

    await page.locator('[data-action="admin-delete-job"][data-job-id="10"]').click();
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['admin-page'].state.jobs.length === 1,
    );
    let state = await partState(page, 'admin-page');
    assert.equal(
      state.problemRows.some((row) => row.youtubeId === 'yt-one'),
      false,
    );
    assert.equal(state.statusSummary.find((row) => row.status === 'queued').videoCount, 0);
    assert.equal(state.statusSummary.find((row) => row.status === 'none').videoCount, 1);

    await page
      .locator('[data-action="admin-reset-video-status"][data-youtube-id="yt-two"]')
      .click();
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['admin-page'].state.problemRows.length === 0,
    );
    state = await partState(page, 'admin-page');
    assert.equal(state.jobs.length, 0);
    assert.equal(state.statusSummary.find((row) => row.status === 'none').videoCount, 2);
    assert.equal(state.statusSummary.find((row) => row.status === 'none').audioCount, 1);
  },
);

browserTest(
  'admin keeps processing jobs disabled and handles stale job and file conflicts',
  async (page) => {
    const alerts = [];
    page.on('dialog', async (dialog) => {
      if (dialog.type() === 'alert') alerts.push(dialog.message());
      await dialog.accept();
    });
    await page.route('**/api/admin/**', (route) =>
      route.fulfill({ status: 409, json: { error: 'job_processing' } }),
    );
    const job = adminState().jobs[0];
    const state = adminState({ jobs: [job, { ...job, id: 11, status: 'processing' }] });
    await mountAdmin(page, state);
    const active = page.locator('[data-job-id="11"]');
    const stale = page.locator('[data-job-id="10"]');
    assert.equal(await active.isDisabled(), true);
    await stale.click();
    await page.waitForFunction(() => {
      const s = window.__VIDIUM_TEST__.instances['admin-page'].state;
      return !s.pendingAction && s.jobs[0].status === 'processing';
    });
    const files = page.locator('[data-action="admin-delete-files"]');
    await files.click();
    await page.waitForFunction(() => {
      const s = window.__VIDIUM_TEST__.instances['admin-page'].state;
      return !s.pendingAction && s.errorMessage;
    });
    assert.equal(await files.textContent(), state.actions.deleteFiles);
    assert.equal(await files.isEnabled(), true);
    assert.equal(await stale.isDisabled(), true);
    assert.equal(await active.isDisabled(), true);
    const current = await partState(page, 'admin-page');
    assert.deepEqual(current.problemRows, state.problemRows);
    assert.deepEqual(current.statusSummary, state.statusSummary);
    assert.deepEqual(current.downloadedVideos, state.downloadedVideos);
    assert.deepEqual(alerts, [state.actions.jobProcessing, state.actions.jobProcessing]);
  },
);

browserTest(
  'admin user role keeps pending controls and rolls back a failed update',
  async (page) => {
    let calls = 0;
    let releaseSuccess;
    await page.route('**/api/admin/user/role', async (route) => {
      calls += 1;
      if (calls === 1) {
        await new Promise((resolve) => {
          releaseSuccess = resolve;
        });
        await route.fulfill({ status: 200, json: { ok: true } });
      } else {
        await route.fulfill({ status: 403, json: { ok: false, error: 'Role denied' } });
      }
    });
    const alerts = [];
    page.on('dialog', async (dialog) => {
      alerts.push(dialog.message());
      await dialog.accept();
    });
    await mountAdmin(page);
    const role = page.locator('[data-action="admin-user-role"][data-user-id="2"]');
    await role.click();
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['admin-page'].state.pendingUserRoleId === 2,
    );
    assert.equal(await role.isDisabled(), true);
    assert.equal((await partState(page, 'admin-page')).users[1].role, 'admin');
    releaseSuccess();
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['admin-page'].state.pendingUserRoleId === 0,
    );
    assert.equal(await role.isChecked(), true);

    await role.click();
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['admin-page'].state.errorMessage === 'Role denied',
    );
    assert.equal((await partState(page, 'admin-page')).users[1].role, 'admin');
    assert.equal(await role.isChecked(), true);
    assert.deepEqual(alerts, ['Role denied']);
  },
);

const queueKey = 'vidium:media-queue:v1';

for (const failure of ['invalid JSON', 'getItem', 'setItem']) {
  browserTest(
    `feed keeps an accepted download on local queue failure: ${failure}`,
    async (page) => {
      await page.route('**/api/download', (route) =>
        route.fulfill({ json: { ok: true, status: 'queued' } }),
      );
      await page.route('**/api/status?*', (route) =>
        route.fulfill({ json: { [UID_ONE]: { video: 'queued', audio: 'none' } } }),
      );
      await mountRealPart(page, {
        partName: 'feed-card-pager',
        id: 'pager',
        state: feedPagerState(),
      });
      const raw = failure === 'invalid JSON' ? '{broken' : '[]';
      await page.evaluate(
        ([key, value, method]) => {
          localStorage.setItem(key, value);
          if (method !== 'invalid JSON')
            Storage.prototype[method] = () => {
              throw new DOMException('denied');
            };
        },
        [queueKey, raw, failure],
      );
      await page
        .locator(`[data-action="download"][data-id="${UID_ONE}"][data-type="video"]`)
        .click();
      await page.getByText('This browser could not access the saved queue').waitFor();
      const state = await partState(page, 'pager');
      assert.equal(state.cards[0].videoStatus, 'queued');
      assert.deepEqual(state.pollingIds, [UID_ONE]);
      assert.equal(await page.evaluate((key) => localStorage[key], queueKey), raw);
    },
  );
}

browserTest(
  'acknowledged open queue refreshes on additions and stops polling on close',
  async (page) => {
    await page.clock.install();
    await mountRealPart(page, { partName: 'media-queue', id: 'queue', state: mediaQueueState() });
    await page.locator('[data-action="open"]').click();
    let calls = 0;
    await page.route('**/api/status?*', (route) => {
      calls++;
      return route.fulfill({ json: { [UID_ONE]: { video: 'downloading' } } });
    });
    await page.evaluate(async (uid) => {
      const { addQueueItem } = await import('/static/js/media-queue.js');
      addQueueItem({ uid, type: 'video', status: 'queued' });
      addQueueItem({ uid, type: 'audio', status: 'ready' });
    }, UID_ONE);
    await page.clock.runFor(1);
    await page.locator('.media-queue-status-downloading').waitFor();
    assert.equal(await page.locator('.media-queue-row').count(), 2);
    assert.equal((await partState(page, 'queue')).queueHintActive, false);
    await page.locator('[data-action="close"]').click();
    await page.clock.runFor(15000);
    assert.equal(calls, 1);
  },
);

browserTest(
  'queue panel keeps rows and retries after failed status and removal writes',
  async (page) => {
    await page.clock.install();
    const items = [
      { uid: UID_ONE, type: 'video', title: 'A', status: 'queued', addedAt: 2 },
      { uid: UID_TWO, type: 'audio', title: 'B', status: 'ready', addedAt: 1 },
    ];
    await page.evaluate(
      ([key, rows]) => {
        localStorage.setItem(key, JSON.stringify(rows));
        const save = Storage.prototype.setItem;
        Storage.prototype.setItem = function (name, value) {
          if (name === key) throw new DOMException('full', 'QuotaExceededError');
          return save.call(this, name, value);
        };
        window.restoreWrites = () => {
          Storage.prototype.setItem = save;
        };
      },
      [queueKey, items],
    );
    await page.route('**/api/status?*', (route) =>
      route.fulfill({ json: { [UID_ONE]: { video: 'ready' } } }),
    );
    await mountRealPart(page, { partName: 'media-queue', id: 'queue', state: mediaQueueState() });
    await page.locator('[data-action="open"]').click();
    await page.clock.runFor(1);
    await page.getByText('Storage error').waitFor();
    assert.equal(await page.locator('.media-queue-row').count(), 2);
    assert.deepEqual((await partState(page, 'queue')).items, items);
    await page.locator(`[data-action="remove"][data-uid="${UID_TWO}"]`).click();
    assert.equal(await page.locator('.media-queue-row').count(), 2);
    assert.deepEqual((await partState(page, 'queue')).items, items);
    assert.deepEqual(
      await page.evaluate((key) => JSON.parse(localStorage.getItem(key)), queueKey),
      items,
    );
    await page.evaluate(() => window.restoreWrites());
    await page.clock.runFor(5000);
    await page.getByText('Storage error').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.media-queue-status-ready').count(), 2);
    assert.equal(
      await page.evaluate((key) => JSON.parse(localStorage.getItem(key))[0].status, queueKey),
      'ready',
    );
  },
);

for (const edit of [
  'add B',
  'remove A',
  're-add A',
  'remove and re-add A in the same millisecond',
]) {
  browserTest(`media queue preserves a second tab's ${edit} during a poll`, async (page) => {
    const sameTime = edit.startsWith('remove and');
    if (sameTime) await page.clock.setFixedTime(new Date('2026-08-16T12:00:00Z'));
    const popup = page.waitForEvent('popup');
    await page.evaluate(() => {
      window.open('/');
    });
    const other = await popup;
    await other.waitForLoadState();
    const a = await page.evaluate(
      async ([key, uid, frozen]) => {
        const item = { uid, type: 'video', title: 'A', status: 'queued', addedAt: 1 };
        if (frozen) {
          const { addQueueItem } = await import('/static/js/media-queue.js');
          return addQueueItem(item).items[0];
        }
        localStorage.setItem(key, JSON.stringify([item]));
        return item;
      },
      [queueKey, UID_ONE, sameTime],
    );
    const held = Promise.withResolvers();
    await page.route('**/api/status?*', (route) => held.resolve(route), { times: 1 });
    await mountRealPart(page, { partName: 'media-queue', id: 'queue', state: mediaQueueState() });
    await page.locator('[data-action="open"]').click();
    const route = await held.promise;
    assert.equal(new URL(route.request().url()).searchParams.get('ids'), UID_ONE);

    let expected = [];
    if (edit === 'remove A' || sameTime) {
      await other.evaluate(async (item) => {
        const { removeQueueItem } = await import('/static/js/media-queue.js');
        removeQueueItem(item);
      }, a);
      assert.equal(await other.evaluate((key) => localStorage.getItem(key), queueKey), '[]');
    }
    if (edit !== 'remove A') {
      const uid = edit === 'add B' ? UID_TWO : UID_ONE;
      await other.route('**/api/download', (r) =>
        r.fulfill({ json: { ok: true, status: 'queued' } }),
      );
      await other.route('**/api/status?*', (r) =>
        r.fulfill({ json: { [uid]: { video: 'queued', audio: 'none' } } }),
      );
      await mountRealPart(other, {
        partName: 'feed-card-pager',
        id: 'pager',
        state: feedPagerState({ cards: [card({ uid, title: edit === 'add B' ? 'B' : 'A' })] }),
      });
      await other.locator('[data-action="download"][data-type="video"]').click();
      await other.waitForFunction(
        () => window.__VIDIUM_TEST__.instances.pager.state.cards[0].videoStatus === 'queued',
      );
      expected = await other.evaluate((key) => JSON.parse(localStorage.getItem(key)), queueKey);
      assert.equal(expected[0].uid, uid);
      if (sameTime) assert.equal(expected[0].addedAt, a.addedAt);
      else assert.ok(expected[0].addedAt > a.addedAt);
      if (edit === 'add B') expected[1] = { ...a, status: 'ready' };
    }
    await route.fulfill({ json: { [UID_ONE]: { video: 'ready' } } });
    await page.waitForFunction(() => !window.__VIDIUM_TEST__.instances.queue.private.pollAbort);
    assert.deepEqual(
      await page.evaluate((key) => JSON.parse(localStorage.getItem(key)), queueKey),
      expected,
    );
    await page.locator('[data-action="close"]').click();
    await page.route('**/api/status?*', (r) => r.fulfill({ json: {} }));
    await page.locator('[data-action="open"]').click();
    assert.deepEqual((await partState(page, 'queue')).items, expected);
  });
}

browserTest(
  'media queue reads, normalizes, removes, and clears valid localStorage items',
  async (page) => {
    await page.clock.install({ time: new Date('2026-08-16T12:00:00Z') });
    await page.evaluate(
      ({ first, second }) => {
        localStorage.setItem(
          'vidium:media-queue:v1',
          JSON.stringify([
            { uid: first, type: 'video', title: 'Older', status: 'queued', addedAt: 10 },
            { uid: first, type: 'video', title: 'Newest', status: 'downloading', addedAt: 30 },
            { uid: second, type: 'audio', title: 'Second', status: 'ready', addedAt: 20 },
            { uid: 'bad', type: 'audio' },
          ]),
        );
      },
      { first: UID_ONE, second: UID_TWO },
    );
    await mountRealPart(page, {
      partName: 'media-queue',
      id: 'media-queue',
      state: mediaQueueState(),
    });
    await page.locator('[data-action="open"]').click();
    const opened = await partState(page, 'media-queue');
    assert.deepEqual(
      opened.items.map((item) => [item.uid, item.title, item.status]),
      [
        [UID_ONE, 'Newest', 'downloading'],
        [UID_TWO, 'Second', 'ready'],
      ],
    );
    assert.equal(await page.locator('.media-queue-row').count(), 2);

    await page.locator(`[data-action="remove"][data-uid="${UID_ONE}"]`).click();
    assert.deepEqual(
      (await partState(page, 'media-queue')).items.map((item) => item.uid),
      [UID_TWO],
    );
    await page.locator(`[data-action="remove"][data-uid="${UID_TWO}"]`).click();
    assert.equal((await partState(page, 'media-queue')).items.length, 0);
    assert.deepEqual(
      await page.evaluate(() => JSON.parse(localStorage.getItem('vidium:media-queue:v1'))),
      [],
    );
    assert.equal((await page.locator('[data-ref="items"]').textContent()).trim(), 'Queue is empty');
  },
);

browserTest(
  'media queue tolerates corrupt localStorage and reports storage access failure',
  async (page) => {
    await page.evaluate(() => localStorage.setItem('vidium:media-queue:v1', '{broken'));
    await mountRealPart(page, {
      partName: 'media-queue',
      id: 'media-queue',
      state: mediaQueueState(),
    });
    await page.locator('[data-action="open"]').click();
    assert.equal((await partState(page, 'media-queue')).items.length, 0);
    assert.equal((await partState(page, 'media-queue')).storageError, true);
    assert.equal(await page.evaluate((key) => localStorage.getItem(key), queueKey), '{broken');

    await page.locator('[data-action="close"]').click();
    await page.evaluate(() => {
      Object.defineProperty(Storage.prototype, 'getItem', {
        configurable: true,
        value() {
          throw new DOMException('denied');
        },
      });
    });
    await page.locator('[data-action="open"]').click();
    assert.equal((await partState(page, 'media-queue')).storageError, true);
    assert.match(await page.locator('[data-ref="items"]').textContent(), /Storage error/);
  },
);

browserTest('media queue item-added hint uses clock and listener cleanup', async (page) => {
  await page.clock.install({ time: new Date('2026-08-16T12:00:00Z') });
  await mountRealPart(page, {
    partName: 'media-queue',
    id: 'media-queue',
    state: mediaQueueState(),
  });
  await page.evaluate(() => dispatchEvent(new CustomEvent('vidium:media-queue-item-added')));
  assert.equal((await partState(page, 'media-queue')).queueHintActive, true);
  assert.match(await page.locator('[data-ref="openButton"]').getAttribute('class'), /hint/);
  await page.clock.runFor(5000);
  assert.equal((await partState(page, 'media-queue')).queueHintActive, false);

  await page.locator('[data-action="open"]').click();
  await page.locator('[data-action="close"]').click();
  await page.evaluate(() => dispatchEvent(new CustomEvent('vidium:media-queue-item-added')));
  assert.equal((await partState(page, 'media-queue')).queueHintActive, false);

  await destroyPart(page, 'media-queue');
  await page.evaluate(() => {
    window.__VIDIUM_TEST__.instances['media-queue'].state.queueHintActive = false;
    dispatchEvent(new CustomEvent('vidium:media-queue-item-added'));
  });
  assert.equal((await partState(page, 'media-queue')).queueHintActive, false);
});

browserTest(
  'media queue polling updates status and destroy aborts polling and timers',
  async (page) => {
    await page.clock.install({ time: new Date('2026-08-16T12:00:00Z') });
    await page.evaluate((uid) => {
      localStorage.setItem(
        'vidium:media-queue:v1',
        JSON.stringify([{ uid, type: 'video', title: 'Queued', status: 'queued', addedAt: 1 }]),
      );
    }, UID_ONE);
    let calls = 0;
    let releasePending;
    await page.route('**/api/status?*', async (route) => {
      calls += 1;
      if (calls === 1) {
        await route.fulfill({
          status: 200,
          json: { [UID_ONE]: { video: 'ready', audio: 'none' } },
        });
        return;
      }
      await new Promise((resolve) => {
        releasePending = resolve;
      });
      await route
        .fulfill({
          status: 200,
          json: { [UID_ONE]: { video: 'ready', audio: 'none' } },
        })
        .catch(() => {});
    });
    await mountRealPart(page, {
      partName: 'media-queue',
      id: 'media-queue',
      state: mediaQueueState(),
    });
    await page.locator('[data-action="open"]').click();
    await page.clock.runFor(0);
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['media-queue'].state.items[0].status === 'ready',
    );
    assert.match(await page.locator('.media-queue-status').textContent(), /Ready/);
    assert.equal(
      await page.evaluate(
        () => JSON.parse(localStorage.getItem('vidium:media-queue:v1'))[0].status,
      ),
      'ready',
    );

    await page.evaluate(() => {
      const part = window.__VIDIUM_TEST__.instances['media-queue'];
      part.set('items', [{ ...part.state.items[0], status: 'queued' }]);
      part.set('open', false);
      part.set('open', true);
    });
    await page.clock.runFor(0);
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['media-queue'].private.pollAbort,
    );
    await page.evaluate(() => {
      window.__mediaQueuePollSignal =
        window.__VIDIUM_TEST__.instances['media-queue'].private.pollAbort.signal;
    });
    await destroyPart(page, 'media-queue');
    assert.equal(await page.evaluate(() => window.__mediaQueuePollSignal.aborted), true);
    releasePending();
    await page.clock.runFor(10000);
    assert.equal((await partState(page, 'media-queue')).items[0].status, 'queued');
    assert.equal(await page.locator('.media-queue').count(), 0);
  },
);

browserTest(
  'media queue polling reports one warning per failure streak and retries',
  async (page) => {
    await page.clock.install({ time: new Date('2026-08-16T12:00:00Z') });
    const warnings = [];
    page.on('console', (message) => {
      if (message.type() === 'warning') warnings.push(message.text());
    });
    await page.evaluate((uid) => {
      localStorage.setItem(
        'vidium:media-queue:v1',
        JSON.stringify([{ uid, type: 'video', title: 'Queued', status: 'queued', addedAt: 1 }]),
      );
    }, UID_ONE);
    let calls = 0;
    await page.route('**/api/status?*', async (route) => {
      calls += 1;
      await page.evaluate((value) => {
        window.__statusPollCalls = value;
      }, calls);
      await route.fulfill({ status: 503, json: { error: 'temporary' } });
    });
    await mountRealPart(page, {
      partName: 'media-queue',
      id: 'media-queue',
      state: mediaQueueState(),
    });
    await page.locator('[data-action="open"]').click();
    await page.clock.runFor(0);
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['media-queue'].private.pollErrorReported,
    );
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['media-queue'].private.pollTimer !== null,
    );
    await page.clock.runFor(5000);
    await page.waitForFunction(() => window.__statusPollCalls === 2);

    assert.equal(calls, 2);
    assert.equal(
      warnings.filter((value) => value.includes('Media queue polling failed')).length,
      1,
    );
  },
);

async function mockPlayerMedia(page, id, values = {}) {
  await page.evaluate(
    ({ instanceId, initial }) => {
      const media = window.__VIDIUM_TEST__.instances[instanceId].refs.media;
      let currentTime = initial.currentTime ?? 0;
      let duration = initial.duration ?? 1800;
      let paused = initial.paused ?? true;
      let playbackRate = 1;
      window.__mediaCalls = { play: 0, pause: 0 };
      Object.defineProperties(media, {
        currentTime: {
          configurable: true,
          get: () => currentTime,
          set: (value) => {
            currentTime = Number(value);
          },
        },
        duration: {
          configurable: true,
          get: () => duration,
          set: (value) => {
            duration = Number(value);
          },
        },
        paused: {
          configurable: true,
          get: () => paused,
        },
        playbackRate: {
          configurable: true,
          get: () => playbackRate,
          set: (value) => {
            playbackRate = Number(value);
          },
        },
      });
      media.play = async () => {
        window.__mediaCalls.play += 1;
        paused = false;
        media.dispatchEvent(new Event('play'));
      };
      media.pause = () => {
        window.__mediaCalls.pause += 1;
        paused = true;
        media.dispatchEvent(new Event('pause'));
      };
      window.__setMedia = (next) => {
        if ('currentTime' in next) currentTime = Number(next.currentTime);
        if ('duration' in next) duration = Number(next.duration);
        if ('paused' in next) paused = Boolean(next.paused);
      };
    },
    { instanceId: id, initial: values },
  );
}

browserTest('player resumes only inside valid bounds and drops stale progress', async (page) => {
  const now = new Date('2026-08-16T12:00:00Z');
  await page.clock.install({ time: now });
  const state = playerState();
  await page.evaluate(
    ({ key, updatedAt }) => {
      localStorage.setItem(key, JSON.stringify({ time: 120, updatedAt }));
    },
    { key: state.resumeKey, updatedAt: now.getTime() },
  );
  await mountRealPart(page, {
    partName: 'player-page',
    id: 'player-page',
    state,
  });
  await mockPlayerMedia(page, 'player-page', { duration: 1800, currentTime: 0 });
  await page.locator('[data-ref="media"]').dispatchEvent('loadedmetadata');
  assert.equal(
    await page.evaluate(
      () => window.__VIDIUM_TEST__.instances['player-page'].refs.media.currentTime,
    ),
    120,
  );

  const bounds = await page.evaluate(
    ({ key, nowMs }) => {
      const part = window.__VIDIUM_TEST__.instances['player-page'];
      const media = part.refs.media;
      const results = {};

      window.__setMedia({ currentTime: 0, duration: 1800 });
      localStorage.setItem(key, JSON.stringify({ time: 4, updatedAt: nowMs }));
      part.private.restore();
      results.belowMinimum = media.currentTime;

      window.__setMedia({ currentTime: 0, duration: 1800 });
      localStorage.setItem(key, JSON.stringify({ time: 1795, updatedAt: nowMs }));
      part.private.restore();
      results.nearEnd = media.currentTime;
      results.nearEndRemoved = localStorage.getItem(key) === null;

      window.__setMedia({ currentTime: 0, duration: 1800 });
      localStorage.setItem(
        key,
        JSON.stringify({ time: 300, updatedAt: nowMs - 31 * 24 * 60 * 60 * 1000 }),
      );
      part.private.restore();
      results.stale = media.currentTime;
      results.staleRemoved = localStorage.getItem(key) === null;
      return results;
    },
    { key: state.resumeKey, nowMs: now.getTime() },
  );
  assert.deepEqual(bounds, {
    belowMinimum: 0,
    nearEnd: 0,
    nearEndRemoved: true,
    stale: 0,
    staleRemoved: true,
  });
});

browserTest('player saves and clears progress while respecting end margin', async (page) => {
  await page.clock.install({ time: new Date('2026-08-16T12:00:00Z') });
  const state = playerState();
  await mountRealPart(page, {
    partName: 'player-page',
    id: 'player-page',
    state,
  });
  await mockPlayerMedia(page, 'player-page', { duration: 1800, currentTime: 100 });
  await page.clock.runFor(5000);
  const saved = await page.evaluate(
    (key) => JSON.parse(localStorage.getItem(key)),
    state.resumeKey,
  );
  assert.equal(saved.time, 100);
  assert.equal(Number.isFinite(saved.updatedAt), true);

  await page.locator('[data-ref="media"]').dispatchEvent('ended');
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), state.resumeKey), null);

  await page.evaluate(() => window.__setMedia({ currentTime: 1795 }));
  await page.clock.runFor(5000);
  assert.equal(await page.evaluate((key) => localStorage.getItem(key), state.resumeKey), null);
});

browserTest(
  'player supports relative and chapter seek and updates the active chapter',
  async (page) => {
    await page.clock.install({ time: new Date('2026-08-16T12:00:00Z') });
    await page.route('**/api/play', (route) => route.fulfill({ status: 200, json: { ok: true } }));
    await mountRealPart(page, {
      partName: 'player-page',
      id: 'player-page',
      state: playerState(),
    });
    await mockPlayerMedia(page, 'player-page', { currentTime: 100, duration: 1800 });
    await page.locator('[data-action="seek"][data-seek="15"]').click();
    assert.equal(
      await page.evaluate(
        () => window.__VIDIUM_TEST__.instances['player-page'].refs.media.currentTime,
      ),
      115,
    );

    await page.evaluate(() => window.__setMedia({ currentTime: 10 }));
    await page.locator('[data-action="seek"][data-seek="-30"]').click();
    assert.equal(
      await page.evaluate(
        () => window.__VIDIUM_TEST__.instances['player-page'].refs.media.currentTime,
      ),
      0,
    );

    await page.locator('[data-action="chapter-seek"][data-chapter-start="60"]').click();
    assert.equal(
      await page.evaluate(
        () => window.__VIDIUM_TEST__.instances['player-page'].refs.media.currentTime,
      ),
      60,
    );
    assert.equal((await partState(page, 'player-page')).activeChapterStart, 60);
    assert.match(
      await page
        .locator('[data-action="chapter-seek"][data-chapter-start="60"]')
        .getAttribute('class'),
      /is-active/,
    );
  },
);

browserTest(
  'player playback rate and play/pause events synchronize state and DOM',
  async (page) => {
    await page.clock.install({ time: new Date('2026-08-16T12:00:00Z') });
    await page.route('**/api/play', (route) => route.fulfill({ status: 200, json: { ok: true } }));
    await mountRealPart(page, {
      partName: 'player-page',
      id: 'player-page',
      state: playerState(),
    });
    await mockPlayerMedia(page, 'player-page', { paused: true });
    await page.locator('[data-action="toggle-rate"]').click();
    assert.equal((await partState(page, 'player-page')).playbackRate, 1.25);
    assert.equal(
      await page.evaluate(
        () => window.__VIDIUM_TEST__.instances['player-page'].refs.media.playbackRate,
      ),
      1.25,
    );
    assert.match(await page.locator('[data-ref="rateButton"]').getAttribute('class'), /is-active/);

    await page.locator('[data-action="toggle-play"]').click();
    assert.equal((await partState(page, 'player-page')).paused, false);
    assert.doesNotMatch(
      await page.locator('[data-ref="playButton"]').getAttribute('class'),
      /is-paused/,
    );
    await page.locator('[data-action="toggle-play"]').click();
    assert.equal((await partState(page, 'player-page')).paused, true);
    assert.match(await page.locator('[data-ref="playButton"]').getAttribute('class'), /is-paused/);
  },
);

browserTest('player records the first play event only once', async (page) => {
  await page.clock.install({ time: new Date('2026-08-16T12:00:00Z') });
  let playRequests = 0;
  await page.route('**/api/play', async (route) => {
    playRequests += 1;
    await route.fulfill({ status: 200, json: { ok: true } });
  });
  await mountRealPart(page, {
    partName: 'player-page',
    id: 'player-page',
    state: playerState(),
  });
  await mockPlayerMedia(page, 'player-page', { paused: true });
  await page.evaluate(() => {
    const media = window.__VIDIUM_TEST__.instances['player-page'].refs.media;
    media.dispatchEvent(new Event('play'));
    media.dispatchEvent(new Event('pause'));
    media.dispatchEvent(new Event('play'));
  });
  await page.waitForFunction(
    () => window.__VIDIUM_TEST__.instances['player-page'].private.playRecorded,
  );
  assert.equal(playRequests, 1);
});

browserTest(
  'player handles browser play rejection and reports failed play recording',
  async (page) => {
    await page.clock.install({ time: new Date('2026-08-16T12:00:00Z') });
    const warnings = [];
    const pageErrors = [];
    page.on('console', (message) => {
      if (message.type() === 'warning') warnings.push(message.text());
    });
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.route('**/api/play', (route) =>
      route.fulfill({ status: 503, json: { error: 'temporary' } }),
    );
    await mountRealPart(page, {
      partName: 'player-page',
      id: 'player-page',
      state: playerState(),
    });
    await mockPlayerMedia(page, 'player-page', { paused: true });
    await page.evaluate(() => {
      const media = window.__VIDIUM_TEST__.instances['player-page'].refs.media;
      media.play = () =>
        Promise.reject(Object.assign(new Error('autoplay blocked'), { name: 'NotAllowedError' }));
    });

    await page.locator('[data-action="toggle-play"]').click();
    await page.evaluate(() => {
      window.__VIDIUM_TEST__.instances['player-page'].refs.media.dispatchEvent(new Event('play'));
    });
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['player-page'].private.playRecordErrorReported,
    );

    assert.deepEqual(pageErrors, []);
    assert.equal(
      warnings.filter((value) => value.includes('play event recording failed')).length,
      1,
    );
    assert.equal(warnings.filter((value) => value.includes('media play failed')).length, 0);
  },
);

browserTest('player reports resume storage failure without breaking controls', async (page) => {
  await page.clock.install({ time: new Date('2026-08-16T12:00:00Z') });
  const warnings = [];
  const pageErrors = [];
  page.on('console', (message) => {
    if (message.type() === 'warning') warnings.push(message.text());
  });
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await mountRealPart(page, {
    partName: 'player-page',
    id: 'player-page',
    state: playerState(),
  });
  await mockPlayerMedia(page, 'player-page', { currentTime: 100, paused: true });
  await page.evaluate(() => {
    Object.defineProperty(Storage.prototype, 'setItem', {
      configurable: true,
      value() {
        throw new DOMException('denied');
      },
    });
  });

  await page.locator('[data-action="seek"][data-seek="15"]').click();
  await page.waitForFunction(
    () => window.__VIDIUM_TEST__.instances['player-page'].private.resumeStorageErrorReported,
  );

  assert.deepEqual(pageErrors, []);
  assert.equal(
    warnings.filter((value) => value.includes('resume storage is unavailable')).length,
    1,
  );
  assert.equal(
    await page.evaluate(
      () => window.__VIDIUM_TEST__.instances['player-page'].refs.media.currentTime,
    ),
    115,
  );
});

browserTest(
  'player share and clipboard handle success, rejection, and late completion after destroy',
  async (page) => {
    await page.clock.install({ time: new Date('2026-08-16T12:00:00Z') });
    await mountRealPart(page, {
      partName: 'player-page',
      id: 'player-page',
      state: playerState(),
    });
    await page.evaluate(() => {
      window.__shareCalls = 0;
      Object.defineProperty(navigator, 'share', {
        configurable: true,
        value: async () => {
          window.__shareCalls += 1;
        },
      });
    });
    await page.locator('[data-action="share"]').click();
    await page.waitForFunction(() => window.__shareCalls === 1);
    assert.equal((await partState(page, 'player-page')).shareStatus, 'idle');

    await page.evaluate(() => {
      Object.defineProperty(navigator, 'share', {
        configurable: true,
        value: async () => {
          throw new Error('cancelled');
        },
      });
    });
    await page.locator('[data-action="share"]').click();
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['player-page'].state.shareStatus === 'idle',
    );

    await page.evaluate(() => {
      Object.defineProperty(navigator, 'share', { configurable: true, value: undefined });
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async () => {} },
      });
    });
    await page.locator('[data-action="share"]').click();
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['player-page'].state.shareStatus === 'copied',
    );
    assert.match(
      await page.locator('[data-ref="shareButton"]').getAttribute('class'),
      /is-success/,
    );
    await page.clock.runFor(500);
    assert.equal((await partState(page, 'player-page')).shareStatus, 'idle');

    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: async () => {
            throw new Error('denied');
          },
        },
      });
    });
    await page.locator('[data-action="share"]').click();
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['player-page'].state.shareStatus === 'idle',
    );

    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: () =>
            new Promise((resolve) => {
              window.__resolveClipboard = resolve;
            }),
        },
      });
    });
    await page.locator('[data-action="share"]').click();
    await page.waitForFunction(
      () => window.__VIDIUM_TEST__.instances['player-page'].state.shareStatus === 'copying',
    );
    await destroyPart(page, 'player-page');
    await page.evaluate(() => window.__resolveClipboard());
    await page.evaluate(() => Promise.resolve());
    assert.equal((await partState(page, 'player-page')).shareStatus, 'copying');
  },
);

browserTest('player sleep timer counts down and pauses media at expiry', async (page) => {
  await page.clock.install({ time: new Date('2026-08-16T12:00:00Z') });
  await mountRealPart(page, {
    partName: 'player-page',
    id: 'player-page',
    state: playerState({
      mediaDurationSeconds: 10,
      sleepDurationSeconds: 3,
      sleepRemainingSeconds: 3,
    }),
  });
  await mockPlayerMedia(page, 'player-page', { paused: false, duration: 10 });
  await page.locator('[data-action="sleep"]').click();
  assert.equal((await partState(page, 'player-page')).sleepDeadline > 0, true);
  assert.match(await page.locator('[data-ref="sleepButton"]').getAttribute('class'), /is-active/);
  for (let step = 0; step < 6; step += 1) {
    if ((await partState(page, 'player-page')).sleepRemainingSeconds === 0) break;
    await page.clock.runFor(1001);
  }
  const result = await page.evaluate(() => ({
    state: window.__VIDIUM_TEST__.instances['player-page'].state,
    calls: window.__mediaCalls,
  }));
  assert.equal(result.state.sleepRemainingSeconds, 0);
  assert.equal(result.state.sleepDeadline, 0);
  assert.equal(result.calls.pause, 1);
  assert.equal((await page.locator('[data-ref="sleepCountdown"]').textContent()).trim(), '0:00');
});

browserTest('player destroy removes media listeners and all timers', async (page) => {
  await page.clock.install({ time: new Date('2026-08-16T12:00:00Z') });
  let playRequests = 0;
  await page.route('**/api/play', (route) => {
    playRequests += 1;
    return route.fulfill({ status: 200, json: { ok: true } });
  });
  const state = playerState();
  await mountRealPart(page, {
    partName: 'player-page',
    id: 'player-page',
    state,
  });
  await mockPlayerMedia(page, 'player-page', { paused: true, currentTime: 100, duration: 1800 });
  await destroyPart(page, 'player-page');
  await page.evaluate((key) => {
    const part = window.__VIDIUM_TEST__.instances['player-page'];
    part.state.paused = true;
    localStorage.setItem(key, 'sentinel');
    part.refs.media.dispatchEvent(new Event('play'));
    part.refs.media.dispatchEvent(new Event('pause'));
    part.refs.media.dispatchEvent(new Event('loadedmetadata'));
    part.refs.media.dispatchEvent(new Event('ended'));
  }, state.resumeKey);
  assert.equal(
    await page.evaluate((key) => localStorage.getItem(key), state.resumeKey),
    'sentinel',
  );
  await page.clock.runFor(15000);
  assert.equal(playRequests, 0);
  assert.equal((await partState(page, 'player-page')).paused, true);
  assert.equal(
    await page.evaluate((key) => localStorage.getItem(key), state.resumeKey),
    'sentinel',
  );
  assert.equal(await page.locator('.player').count(), 0);
});

browserTest(
  'back-top follows scroll state, scrolls to top, and removes its listener',
  async (page) => {
    await page.evaluate(() => {
      let scrollY = 0;
      Object.defineProperty(window, 'scrollY', {
        configurable: true,
        get: () => scrollY,
      });
      window.__setScrollY = (value) => {
        scrollY = value;
      };
      window.__scrollCalls = [];
      window.scrollTo = (options) => window.__scrollCalls.push(options);
    });
    await mountRealPart(page, {
      partName: 'back-top',
      id: 'back-top',
      state: { visible: false, eventScrollTop: 0 },
    });
    await page.evaluate(() => {
      window.__setScrollY(500);
      dispatchEvent(new Event('scroll'));
    });
    assert.equal((await partState(page, 'back-top')).visible, true);
    assert.match(await page.locator('[data-ref="button"]').getAttribute('class'), /visible/);
    await page.locator('[data-action="top"]').click();
    assert.deepEqual(await page.evaluate(() => window.__scrollCalls), [
      { top: 0, behavior: 'smooth' },
    ]);

    await destroyPart(page, 'back-top');
    await page.evaluate(() => {
      const part = window.__VIDIUM_TEST__.instances['back-top'];
      part.state.visible = false;
      window.__setScrollY(600);
      dispatchEvent(new Event('scroll'));
    });
    assert.equal((await partState(page, 'back-top')).visible, false);
  },
);
