import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const deploy = await readFile(new URL('../deploy.sh', import.meta.url), 'utf8');
const remote = deploy.split("<<'REMOTE'\n")[1].split('\nREMOTE')[0];

async function checkRestart(t, failures) {
  const directory = await mkdtemp(join(tmpdir(), 'vidium-deploy-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const mocks = `
systemctl() { :; }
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
  const result = spawnSync('bash', ['-s', '--', directory, 'test-revision'], {
    input: mocks + remote,
    encoding: 'utf8',
    env: {
      ...process.env,
      MOCK_COUNTER: join(directory, 'attempts'),
      MOCK_FAILURES: String(failures),
    },
  });
  assert.ifError(result.error);
  return { ...result, directory };
}

test('deploy suppresses transient HTTP errors and records a healthy revision', async (t) => {
  const result = await checkRestart(t, 2);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.equal(await readFile(join(result.directory, 'attempts'), 'utf8'), '3\n');
  assert.equal(
    await readFile(join(result.directory, '.deployed-revision'), 'utf8'),
    'test-revision\n',
  );
});

test('deploy reports the last HTTP error after all retries without recording a revision', async (t) => {
  const result = await checkRestart(t, 10);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /HTTP smoke check failed/);
  assert.match(result.stderr, /curl: \(7\) Connection refused, attempt 10/);
  assert.equal((result.stderr.match(/curl:/g) ?? []).length, 1);
  await assert.rejects(readFile(join(result.directory, '.deployed-revision')), { code: 'ENOENT' });
});
