# Stage 9 release checks

Base: `8dca405`. One worker, three groups, one SQLite queue. See
[runtime](server-runtime.md#queue-scheduling) and [rollback](deploy.md#live-download-limits-stage-9).

## Interface and compatibility

Admin-only `GET /api/admin/worker-limits` and same-origin `POST` on the same
route. The request is `{"media_slots":1,"thumbnail_slots":1,"ytdlp_limit":2}`.
The response contains `ok`, `limits` and `processing` by group. Only schema
addition: `worker_limits(id=1, media_slots, thumbnail_slots, ytdlp_limit)`.
The optional row is written atomically. No new dependency, environment variable,
worker, service, queue payload or media layout.

## Verification

- TypeScript 6.0.3, Biome 2.4.12 lint and format checks passed.
- `node --run test:coverage:server`: 170 passed, no skips. Lines 94.99%,
  branches 88.00%, functions 93.81%. Partial crawls retained entries during
  proxy failures; cookie preparation and executable lookup errors retained
  the probe delay.
- `node --run test:browser`: 62 passed in Google Chrome 158. Local
  `node --test scripts/tests/audio-remux.test.mjs`: 1 passed with real FFmpeg.
- Temporary checkouts from `git archive` of stage 8 and stage 9: both built
  32 static assets. Fresh stage 9 used 1/1/2. Reopened copies in sequence
  8 → 9 → 9 → 8 → 9, checking SQLite integrity and baking the admin page.
  A pending retry survived upgrade; the old consumer claimed and completed it
  despite a saved pause. Stage 9 saw both the completion and the saved pause.
  The server suite also checks repeated bootstrap without schema churn.
- Linux crash tests used private DB, media, fake binaries and fetch. A second
  worker was refused before recovery. Killing Node left detached writers alive;
  tests killed their groups and checked termination before reusing the DB and
  lock file. Covered `.part`, interrupted MP4/M4A chapters, missing/empty
  outputs and six simultaneous jobs (three media, one crawl, two thumbnails).
  Recovery preserved attempts and priority, excluded Shorts and did not
  republish healthy files. Empty MP4 and M4A recovered on the last attempt
  with a downloader that skips existing destinations. Both zero limits survived restart.
- `EXPLAIN QUERY PLAN`, 10,000 mixed downloads plus crawl and busy leading
  keys: `SEARCH jobs USING INDEX idx_jobs_{media,thumbnail,catalog} (status=?)`;
  normal-only adds `AND priority=?`. For both download groups the correlated
  check uses `SEARCH running USING INDEX idx_jobs_status (status=?)`. Update
  target uses the integer primary key. No full jobs scan or temporary sort.
  The next eligible high/normal media IDs were 11/5; thumbnail ID was 4.
- Local Node 24.23.0 rather than CI's pinned 24.19.0. Used installed tools;
  no host provisioning, actual systemd stop, VPS, tunnel, production cookies,
  external yt-dlp traffic, load tuning or deployment. Unit settings checked
  against the template; the process-group test emulates final cgroup cleanup.

## Changed files

- Worker: `src/worker.ts`, `src/worker-types.ts`,
  `src/downloader/processor.ts`, `src/infrastructure/{process,ytdlp,ytdlp-executor}.ts`.
- Storage and queue: `src/lib/db.ts`, `src/queue/{consumer,limits,repository,schema,types}.ts`.
- HTTP and UI: `src/server.ts`, `src/handlers/{api,api-admin}.ts`, `src/pages/lang.ts`,
  `src/parts/admin-page/{baker.ts,handlers.js,template.js}`, `src/static/css/style.css`.
- Tests in `scripts/tests/`: `frontend-browser-test-states.mjs`, `frontend-browser.test.mjs`,
  `http-authorization-admin.test.mjs`, `http-catalog.test.mjs`, `http-test-helpers.mjs`,
  `worker-downloader.test.mjs`, `worker-queue.test.mjs`, `worker-restart.test.mjs`,
  `worker-runtime.test.mjs`, `ytdlp.test.mjs`.
- Documentation: `SETUP.md`, `docs/{deploy,server-runtime,stage-9}.md`.

## Remaining work

**9.7 — separate PR after stabilization and the rollback window.** Audit all
`take`, `createTake('sequential')` and `idx_jobs_sequential` uses in application,
tests, migrations and scripts. Move FIFO, priority and retry coverage to real
groups. Remove the old export and group, stop creating the old index and drop
only `idx_jobs_sequential` idempotently. Preserve status, group and active lookup
indexes. Repeat migration and EXPLAIN checks on fresh and upgraded databases;
verify restart does not recreate the retired index.

Active cancellation remains separate. Keep HTTP 409 for protected operations.
