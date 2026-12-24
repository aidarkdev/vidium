import assert from 'node:assert/strict';
import { appendFile, cp, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const deploy = await readFile(new URL('../deploy.sh', import.meta.url), 'utf8');
const remote = deploy.split("<<'REMOTE'\n")[1].split('\nREMOTE')[0];

test('full deploy stops live activation and service before rsync; stop failure aborts', () => {
  const prepare = deploy.split("<<'LIVE'\n")[1].split('\nLIVE')[0];
  assert.ok(deploy.indexOf(prepare) > deploy.indexOf('quality?.status'));
  assert.ok(deploy.indexOf(prepare) < deploy.indexOf('rsync -av'));
  const result = spawnSync('bash', {
    input: `systemctl() { echo "$*"; return 7; }\n${prepare.replace('/etc/systemd/system/vidium-live.socket', 'package.json')}`,
    encoding: 'utf8',
  });
  assert.equal(result.status, 7);
  assert.equal(result.stdout, 'stop vidium-live.socket vidium-live.service\n');
});

test('static build shares the hashed queue module and invalidates its importers', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'vidium-assets-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const path of ['scripts/prepare-static.ts', 'src/engine', 'src/parts', 'src/static']) {
    await cp(new URL(`../../${path}`, import.meta.url), join(dir, path), { recursive: true });
  }
  const queue = '/static/js/media-queue.js';
  const parts = ['feed-card-pager', 'media-queue', 'nav-controls'];
  async function build(name) {
    const out = join(dir, name);
    const result = spawnSync(process.execPath, ['scripts/prepare-static.ts', '--out', out], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    const manifest = JSON.parse(await readFile(join(out, 'asset-manifest.json'), 'utf8'));
    assert.match(manifest[queue], /^\/static\/js\/media-queue\.[a-f0-9]{8}\.js$/);
    await readFile(join(out, manifest[queue]));
    assert.ok(!(await readdir(out, { recursive: true })).some((file) => file.endsWith('.ts')));
    for (const part of parts) {
      const handler = await readFile(join(out, manifest[`/parts/${part}/handlers.js`]), 'utf8');
      assert.ok(handler.includes(`../..${manifest[queue]}`));
    }
    return manifest;
  }
  const before = await build('before');
  await appendFile(join(dir, 'src', queue), '\n// changed\n');
  const after = await build('after');
  assert.notEqual(before[queue], after[queue]);
  for (const part of parts) {
    for (const file of ['handlers.js', 'index.js']) {
      const path = `/parts/${part}/${file}`;
      assert.notEqual(before[path], after[path]);
    }
  }
});

async function checkRestart(t, failures, workerReady = true, inactive = '', staticOnly = false) {
  const directory = await mkdtemp(join(tmpdir(), 'vidium-deploy-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const mocks = `
systemctl() {
  case "$1" in
    show) echo new-invocation ;;
    is-enabled) [[ "$3" == vidium-live.socket ]] ;;
    start|restart) echo "$2" >> "$APP_DIR/restarts" ;;
    is-active)
      if grep -qx vidium-server "$APP_DIR/restarts"; then
        local phase=before
        if [ -f "$MOCK_COUNTER" ]; then phase=after; fi
        if [ "$#" -eq 3 ] && [ "$MOCK_INACTIVE" = "$phase:$3" ]; then return 3; fi
      fi ;;
  esac
}
journalctl() {
  [[ "$*" == *"_SYSTEMD_INVOCATION_ID=new-invocation"* && "$MOCK_READY" == true ]] && echo 'worker started'
}
sleep() { :; }
chown() { :; }
chmod() { :; }
curl() {
  local attempt=0
  if [ -f "$MOCK_COUNTER" ]; then read -r attempt < "$MOCK_COUNTER"; fi
  attempt=$((attempt + 1))
  printf '%s\\n' "$attempt" > "$MOCK_COUNTER"
  if [ "$attempt" -le "$MOCK_FAILURES" ]; then
    echo "curl: (7) Connection refused, attempt $attempt" >&2
    return 7
  fi
}
`;
  const result = spawnSync('bash', ['-s', '--', directory, 'test-revision', String(staticOnly)], {
    input: mocks + remote,
    encoding: 'utf8',
    env: {
      ...process.env,
      MOCK_COUNTER: join(directory, 'attempts'),
      MOCK_FAILURES: String(failures),
      MOCK_READY: String(workerReady),
      MOCK_INACTIVE: inactive,
    },
  });
  assert.ifError(result.error);
  return { ...result, directory };
}

test('deploy suppresses transient HTTP errors and records a healthy revision', async (t) => {
  const result = await checkRestart(t, 2);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(
    await readFile(join(result.directory, 'restarts'), 'utf8'),
    'vidium-worker\nvidium-server\nvidium-live.socket\n',
  );
  assert.equal(await readFile(join(result.directory, 'attempts'), 'utf8'), '3\n');
  assert.equal(
    await readFile(join(result.directory, '.deployed-revision'), 'utf8'),
    'test-revision\n',
  );
});

test('static-only deployment leaves live activation untouched', async (t) => {
  const result = await checkRestart(t, 0, true, '', true);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    await readFile(join(result.directory, 'restarts'), 'utf8'),
    'vidium-worker\nvidium-server\n',
  );
});

test('deploy requires the enabled live socket before recording the revision', async (t) => {
  const result = await checkRestart(t, 0, true, 'after:vidium-live.socket');
  assert.equal(result.status, 3);
  await assert.rejects(readFile(join(result.directory, '.deployed-revision')), { code: 'ENOENT' });
});

test('deploy does not start the new server or record a revision before worker recovery', async (t) => {
  const result = await checkRestart(t, 0, false);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /worker did not finish startup/);
  assert.equal(await readFile(join(result.directory, 'restarts'), 'utf8'), 'vidium-worker\n');
  await assert.rejects(readFile(join(result.directory, '.deployed-revision')), { code: 'ENOENT' });
});

for (const unit of ['vidium-server', 'vidium-worker']) {
  for (const phase of ['before', 'after']) {
    test(`deploy rejects inactive ${unit} ${phase} the HTTP check`, async (t) => {
      const result = await checkRestart(t, 0, true, `${phase}:${unit}`);
      assert.equal(result.status, 3, result.stderr);
      const attempts = readFile(join(result.directory, 'attempts'), 'utf8');
      if (phase === 'before') await assert.rejects(attempts, { code: 'ENOENT' });
      else assert.equal(await attempts, '1\n');
      await assert.rejects(readFile(join(result.directory, '.deployed-revision')), {
        code: 'ENOENT',
      });
    });
  }
}

test('deploy reports the last HTTP error after all retries without recording a revision', async (t) => {
  const result = await checkRestart(t, 10);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /HTTP smoke check failed/);
  assert.match(result.stderr, /curl: \(7\) Connection refused, attempt 10/);
  assert.equal((result.stderr.match(/curl:/g) ?? []).length, 1);
  await assert.rejects(readFile(join(result.directory, '.deployed-revision')), { code: 'ENOENT' });
});
