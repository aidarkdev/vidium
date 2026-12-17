import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runProcess, startProcess } from '../../src/infrastructure/process.ts';

const node = process.execPath;
const limits = { timeoutMs: 5000, maxStdoutBytes: 2 ** 21, graceMs: 100 };
const run = (script, options) => runProcess(node, ['-e', script], { ...limits, ...options });

test('drains both pipes above pipe capacity and passes shell syntax literally', async () => {
  const literal = '$(echo expanded) *';
  const result = await runProcess(
    node,
    [
      '-e',
      `process.stderr.write('x'.repeat(2 ** 21));
     process.stdout.write(process.argv[1] + 'я'.repeat(2 ** 19));`,
      literal,
    ],
    limits,
  );
  assert.equal(result, literal + 'я'.repeat(2 ** 19));
});

test('reports spawn failures without exposing arguments', async () => {
  await assert.rejects(runProcess('/missing/vidium/tool', ['private-value'], limits), (error) => {
    assert.match(error.message, /ENOENT/);
    assert.doesNotMatch(error.stack, /private-value/);
    assert.equal(error.spawnargs, undefined);
    return true;
  });
});

test('nonzero exit includes only the diagnostic tail', async () => {
  await assert.rejects(
    run(`process.stderr.write('prefix' + 'x'.repeat(2 ** 20) + 'end'); process.exitCode = 7`),
    (error) => {
      assert.match(error.message, /code 7: x+end$/);
      assert.ok(error.message.length < 17 * 1024);
      return true;
    },
  );
});

test('tolerant mode never accepts overflow, timeout, signals or empty output', async () => {
  const tolerant = { tolerant: true };
  await assert.rejects(
    run(`process.stdout.write('{} '); setInterval(()=>{}, 1000)`, {
      ...tolerant,
      maxStdoutBytes: 2,
    }),
    /stdout exceeded/,
  );
  await assert.rejects(
    run(`console.log('{}'); setInterval(()=>{}, 1000)`, {
      ...tolerant,
      timeoutMs: 250,
    }),
    /timed out/,
  );
  await assert.rejects(
    run(`console.log('{}'); process.kill(process.pid, 'SIGTERM')`, tolerant),
    /SIGTERM/,
  );
  await assert.rejects(run('process.exit(1)', tolerant), /code 1/);
});

test('abort works before spawn and during a running process', async () => {
  await assert.rejects(runProcess('/missing', [], { ...limits, signal: AbortSignal.abort() }), {
    name: 'AbortError',
  });
  const controller = new AbortController();
  const child = startProcess(node, ['-e', `console.log('ready'); setInterval(()=>{}, 1000)`], {
    signal: controller.signal,
  });
  await once(child.stdout, 'data');
  controller.abort();
  await assert.rejects(child.completed, { name: 'AbortError' });
  assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
});

test('stop is idempotent and lets the child exit gracefully', async () => {
  const child = startProcess(node, [
    '-e',
    `
    process.on('SIGTERM', () => process.exit(12));
    console.log('ready');
    setInterval(()=>{}, 1000);
  `,
  ]);
  await once(child.stdout, 'data');
  child.stop();
  child.stop();
  assert.deepEqual(await child.completed, { code: 12, signal: null });
  child.stop();
});

test('Linux timeout stops waiting for inherited pipes after the leader exits', {
  skip: process.platform !== 'linux',
  timeout: 4000,
}, async () => {
  const helper = `
    process.stdout.on('error', () => process.exit(0));
    setInterval(() => process.stdout.write('.'), 50);
    setTimeout(() => process.exit(1), 6000);
  `;
  await assert.rejects(
    run(
      `
    const helper = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(helper)}], {
      detached: true, stdio: ['ignore', 'inherit', 'inherit']
    });
    helper.unref();
  `,
      { timeoutMs: 500, tolerant: true },
    ),
    /timed out/,
  );
});

test('Linux stop rejects when a detached helper keeps the pipes open', {
  skip: process.platform !== 'linux',
  timeout: 4000,
}, async (t) => {
  const child = startProcess(
    node,
    [
      '-e',
      `
    const helper = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 6000)'], {
      detached: true, stdio: ['ignore', 'inherit', 'inherit']
    });
    console.log(helper.pid);
  `,
    ],
    { graceMs: 100 },
  );
  const [data] = await once(child.stdout, 'data');
  const pid = Number(data.toString());
  assert.ok(pid > 1);
  t.after(() => process.kill(pid, 'SIGKILL'));
  child.stop();
  await assert.rejects(child.completed, /did not close its streams/);
  assert.ok(child.stdout.destroyed && child.stderr.destroyed);
});

test('Linux stop kills a resistant helper even after its leader and pipes close', {
  skip: process.platform !== 'linux',
  timeout: 6000,
}, async (t) => {
  const helper = `
    process.on('SIGTERM', () => {});
    process.send(process.pid);
    setTimeout(() => process.exit(1), 10000);
  `;
  const child = startProcess(
    node,
    [
      '-e',
      `
    const helper = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(helper)}], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    });
    helper.on('message', pid => console.log(pid));
  `,
    ],
    { graceMs: 100 },
  );
  t.after(() => child.stop());
  const [data] = await once(child.stdout, 'data');
  const pid = Number(data.toString());
  assert.ok(pid > 1);
  child.stop();
  assert.deepEqual(await child.completed, { code: null, signal: 'SIGTERM' });
  for (let i = 0; i < 50; i++) {
    try {
      // A dead orphan can remain a zombie until PID 1 reaps it.
      if (/^State:\s+Z/m.test(await readFile(`/proc/${pid}/status`, 'utf8'))) return;
    } catch (err) {
      // Reaping before open gives ENOENT; between open and read it can give ESRCH.
      if (err.code === 'ENOENT' || err.code === 'ESRCH') return;
      throw err;
    }
    await delay(20);
  }
  assert.fail('helper still running');
});
