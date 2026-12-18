import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createHttpHarness } from './http-test-helpers.mjs';

test('HTTP server starts and queues metadata without process adapters, yt-dlp or cookies', async (t) => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const resolved = next(specifier, context);
      assert.doesNotMatch(
        resolved.url,
        /node:child_process|\/infrastructure\/(?:process|ytdlp)\.ts$/,
      );
      return resolved;
    },
  });
  t.after(() => hooks.deregister());
  const h = await createHttpHarness('server-only', {
    PATH: '/nonexistent',
    YTDLP_COOKIES: '/nonexistent/cookies.txt',
  });
  t.after(() => h.close());
  const cookie = h.sessionCookie(h.seedUser({ role: 'admin' })).header;
  const response = await h.sameOrigin('/api/video', {
    method: 'POST',
    cookie,
    json: { url: 'https://youtu.be/abcdefghijk' },
  });
  assert.deepEqual(await h.readJson(response, 202), {
    ok: true,
    status: 'queued',
    youtubeId: 'abcdefghijk',
    jobId: 1,
  });
  assert.equal(h.db.prepare('SELECT count(*) AS n FROM videos').get().n, 0);
});
