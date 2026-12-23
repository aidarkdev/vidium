import assert from 'node:assert/strict';
import test from 'node:test';
import { createConsumers } from '../../src/queue/consumer.ts';
import { createDispatcher } from '../../src/queue/dispatcher.ts';

test('independent pools protect shared IDs before execution and reuse the freed slot', async () => {
  const shared = 'shared00001';
  const queues = {
    catalog: [],
    media: [
      { id: 1, resource: shared },
      { id: 2, resource: 'second00001' },
      { id: 3, resource: 'third000001' },
    ],
    thumbnail: [{ id: 4, resource: shared }],
  };
  const gates = new Map();
  const starts = [];
  const refilled = Promise.withResolvers();
  const consumers = createConsumers(
    {
      createTake: (group) => () => queues[group].shift(),
      readLimits: () => ({ media_slots: 2, thumbnail_slots: 1, ytdlp_limit: 2 }),
      setYtdlpLimit() {},
      canStartYtdlp: () => true,
      startLiveCheck() {},
      fatal: assert.fail,
    },
    () => false,
    ({ id, resource }, index) => {
      starts.push([id, index, consumers.isDownloadActive(resource)]);
      const gate = Promise.withResolvers();
      gates.set(id, gate);
      if (id === 3) refilled.resolve();
      return gate.promise;
    },
  );
  consumers.startJobDrains();
  assert.deepEqual(starts, [
    [1, 0, true],
    [2, 1, true],
    [4, 0, true],
  ]);
  gates.get(1).resolve();
  await refilled.promise;
  assert.deepEqual(starts[3], [3, 0, true]);
  assert.equal(consumers.isDownloadActive(shared), true);
  for (const gate of gates.values()) gate.resolve();
  await Promise.all(consumers.activeJobs());
  assert.equal(consumers.isDownloadActive(shared), false);
});

test('one discovery at a time alternates with catalog work, respects cooldown and leaves media free', async () => {
  const starts = [];
  const checks = [Promise.withResolvers(), Promise.withResolvers()];
  const queues = { catalog: [], media: [], thumbnail: [] };
  let ready = true;
  let count = 0;
  const consumers = createConsumers(
    {
      createTake: (group) => () => queues[group].shift(),
      readLimits: () => ({ media_slots: 1, thumbnail_slots: 0, ytdlp_limit: 2 }),
      setYtdlpLimit() {},
      canStartYtdlp: () => ready,
      startLiveCheck() {
        if (!checks[count]) return;
        starts.push('check');
        return checks[count++].promise;
      },
      fatal: assert.fail,
    },
    () => false,
    async ({ id }) => {
      starts.push(id);
    },
  );
  consumers.startJobDrains();
  queues.catalog.push({ id: 1 }, { id: 2 });
  queues.media.push({ id: 3 });
  for (let i = 0; i < 10; i++) consumers.startJobDrains();
  assert.deepEqual(starts, ['check', 3]);
  checks[0].resolve(true);
  await Promise.all(consumers.activeJobs());
  await Promise.all(consumers.activeJobs());
  assert.deepEqual(starts, ['check', 3, 1, 'check']);
  ready = false;
  checks[1].resolve(true);
  await Promise.all(consumers.activeJobs());
  consumers.startJobDrains();
  assert.equal(queues.catalog.length, 1);
  ready = true;
  consumers.startJobDrains();
  await Promise.all(consumers.activeJobs());
  assert.deepEqual(starts, ['check', 3, 1, 'check', 2]);
});

test('dispatcher records exactly one outcome and never trusts an unclaimed download ID', async () => {
  const outcomes = [];
  const logs = [];
  const dispatch = createDispatcher(
    {
      videoExists: () => true,
      completeMetadata: (...args) => outcomes.push(args),
      complete: (id) => outcomes.push([id]),
      fail: (...args) => outcomes.push(args),
      error: (...args) => logs.push(args),
    },
    () => assert.fail('unexpected download'),
  );
  const payload = '{"youtubeId":"shared00001"}';
  await dispatch({ id: 1, type: 'fetch_metadata', payload }, 0);
  await dispatch({ id: 2, type: 'fetch_metadata', payload: '{secret' }, 0);
  await dispatch({ id: 3, type: 'download_video', payload }, 0);
  await dispatch({ id: 4, type: 'crawl_channel', payload: 'null' }, 0);
  assert.deepEqual(outcomes, [
    [1, 'exists'],
    [2, 'metadata_failed', undefined],
    [3, 'invalid video ID', undefined],
    [4, 'invalid crawl payload', undefined],
  ]);
  assert.deepEqual(logs[0], ['job 2 (fetch_metadata) failed:', 'metadata_failed']);
});
