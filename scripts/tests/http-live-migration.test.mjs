import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { createHttpHarness } from './http-test-helpers.mjs';

test('live schema upgrades existing channels disabled and preserves settings across restarts', async (t) => {
  const h = await createHttpHarness('live-migration');
  t.after(() => h.close());
  const { db } = h;
  const restart = () => {
    // Read the migrated schema from a fresh connection, as on a real restart.
    db.close();
    try {
      execFileSync(process.execPath, ['-e', `await import('./src/lib/db.ts')`]);
    } finally {
      db.open();
    }
  };
  const { id } = h.seedChannel({ guestVisible: true, rssEnabled: false });
  db.exec(`DROP TABLE channel_live_status;
           DROP TABLE live_state;
           DROP TABLE live_settings;
           ALTER TABLE channels DROP COLUMN live_enabled`);
  const old = db.prepare('SELECT * FROM channels ORDER BY id').all();
  restart();
  const channels = () =>
    db
      .prepare('SELECT * FROM channels ORDER BY id')
      .all()
      .map((row) => ({ ...row }));
  assert.deepEqual(
    channels(),
    old.map((row) => ({ ...row, live_enabled: 0 })),
  );
  assert.equal(db.prepare('SELECT max_height FROM live_settings').get().max_height, 360);
  db.prepare('UPDATE channels SET live_enabled=1 WHERE id=?').run(id);
  db.exec(`UPDATE live_settings SET max_height=480;
           UPDATE live_state SET generation=7`);
  restart();
  assert.equal(channels().find((row) => row.id === id).live_enabled, 1);
  assert.equal(db.prepare('SELECT max_height FROM live_settings').get().max_height, 480);
  assert.equal(db.prepare('SELECT generation FROM live_state').get().generation, 7);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});
