# Architecture map

Start with a URL in [server.ts](../src/server.ts) or a background task in
[worker.ts](../src/worker.ts). Paths below are relative to `src/`. Test names
refer to `scripts/tests/<name>.test.mjs`; for example, run
`node --test scripts/tests/http-download-feed.test.mjs`. For `frontend-browser`,
run `node --run test:browser`.

## What crosses a process boundary

```text
Browser <-- HTTP --> nginx <-- proxy --> Node server
                       |                    |  +-- checks files, admin deletes --> MEDIA_DIR
                       +-- reads deploy/    |
                        +-- reads MEDIA_DIR  | reads and writes
                                            v
                          SQLite (catalog, sessions, jobs, limits)
                                            ^
                                            | reads and writes
                                      One Node worker
                                            +-- writes and cleans MEDIA_DIR
                                            +-- fetches RSS and thumbnails over HTTP
                                             +-- runs yt-dlp (catalog, media, live discovery)
                                            +-- runs ffmpeg (audio remux)
```

The server enqueues work in SQLite. The worker claims rows and writes results;
the browser polls the server. For playback, Node checks access and sends nginx
an internal URI. In [storage/paths.ts](../src/storage/paths.ts), `mediaPath`
builds the physical filename and `mediaRedirect` builds that URI. See
[protected media](server-runtime.md#protected-media-flow) and [deployment](deploy.md).

For [live playback](server-runtime.md#live-transport-stage-08-staging-only),
the queue worker checks availability in a dedicated `discovery` slot
([scheduling](server-runtime.md#live-channel-discovery), `http-live-discovery`).
Only `handlers/api-live.ts`'s switch
request connects to `vidium-live.socket`. systemd passes the listener to
`live-service.ts`; `live-worker.ts` controls one source and an in-memory
`LiveBuffer`. After authorization nginx follows the internal redirect to
the service's separate data socket. Status reads SQLite. **Check:**
`http-live-transport`, `worker-live`, `deploy` and the
[host rehearsal](live/11-deploy.md).

## What imports what

- `server.ts` imports handlers directly. Handlers use `lib/http.ts` for session,
  role and CSRF checks and select the viewer context. For HTML, `pages/` calls
  server-only `parts/*/baker.ts` modules and assembles flat `__BAKED__` state.
  Browser `parts/*/index.js` façades expose templates and handlers to `engine/core.js`
  through `mount`; keep bakers out of that graph.
- `worker.ts` wires the queue, catalog, downloaders and infrastructure adapters.
  `infrastructure/ytdlp.ts` creates a shared executor registry on import so the
  worker's catalog and media calls share limits and cooldown. Keep process
  adapters out of HTTP imports (`http-server-isolation`).
- Importing `config.ts` validates the environment. Both entry points reach
  `lib/db.ts`, which opens SQLite, initializes schema and seeds the manual
  channel before modules such as `catalog/feed.ts` and `queue/repository.ts`
  prepare statements. Set test paths **before** importing them. For standalone
  data contracts use `catalog/video-types.ts`, `catalog/manual-channel.ts`,
  `catalog/chapters.ts` and `queue/types.ts` (`http-catalog`).
- `queue/consumer.ts` calls `createTake` in `queue/repository.ts` once per
  group. The server and worker start listening or scheduling only under
  `import.meta.main`.

## Four paths through the code

### 1. Add a channel

`POST /api/channel` → `handleAddChannel` in `handlers/admin/channels.ts`
checks admin access, origin and input. `addChannel` in `catalog/add-channel.ts`
normalizes tags and chooses the canonical crawl URL plus a second target for
`/streams`. Inside `immediate` (`BEGIN IMMEDIATE`), `insertChannel` in
`catalog/channels.ts` writes the channel, tag labels and links, and `enqueue`
adds the `crawl_channel` jobs. A duplicate returns `exists` without new work.
After commit, `catalog/crawler.ts` can register discoveries via `ingestVideos`
in `catalog/ingestion.ts`, queuing thumbnails and enabled automatic downloads
only for new rows. **Check:** `http-authorization-admin`, `worker-runtime`.

### 2. Register a video manually

`POST /api/video` → `handleAddVideo` in `handlers/admin/media.ts` →
`requestMetadata` in `queue/repository.ts`. One immediate transaction returns
`exists` or reuses/creates a priority `fetch_metadata` job (202 with `jobId`).
The admin form polls `GET /api/admin/video/job/:id`.

`queue/dispatcher.ts` calls `runMetadata` in `catalog/add-video.ts`. It checks
for an existing video and awaits metadata outside the transaction. On ingestion,
`insertVideos` in `catalog/video-mutations.ts` commits the new row, thumbnail
job and `completeMetadata` result together. If RSS won the race, the result is
`exists` and the original source survives. **Check:** `http-catalog` (race and
rollback), `http-authorization-admin` (polling and failures).

### 3. Follow a failed download to publication

1. `POST /api/download` → `handleDownload` in `handlers/api-media.ts` resolves
   a visible public `uid`. `requestMedia` in `queue/repository.ts` atomically
   promotes pending work or queues missing work and updates the requested kind.
2. `queue/consumer.ts` schedules the claim. `queue/dispatcher.ts` checks the
   payload against the claimed resource and calls `processDownload` in
   `downloader/processor.ts`. `downloader/video.ts` or `downloader/audio.ts`
   sets `downloading` before awaiting external work.
3. On error, the dispatcher calls **`fail` in `queue/repository.ts`**. Its SQL
   decides whether to retry. One immediate transaction records the job outcome
   and matching media status. A retry means `pending` / `queued`, so `/api/status`
   keeps the card polling. After three failed attempts the job is `failed`;
   the kind returns to `none` only without another active owner. Preserve
   `ready`, the other kind and marked Shorts. See the
   [status rules](server-runtime.md#queue-scheduling).
4. A successful retry validates the file (including the remuxed audio output),
   publishes `ready`, then fetches chapters best-effort before job completion.
   SQLite rollback cannot undo file writes. [Recovery](server-runtime.md#recovery)
   can resume chapter lookup for a ready, nonempty regular file.

**Check:** `worker-queue` (rollback), `http-download-feed` (poll between
attempts), `worker-runtime` (publication and restart).

### 4. Change a feed filter and follow a card

`handlers/feed.ts` and `handlers/channel.ts` pass viewer context to their pages.
`bakeChannelPage` in `parts/feed-page/baker.ts` rejects missing or guest-hidden
channels before pager creation; the handler returns 404. Both pages use
`renderFeedLayout` in `pages/feed.ts`. `bakeFeedCardPager` in
`parts/feed-card-pager/baker.ts` and `GET /api/feed/cards` in `handlers/api-feed.ts`
both call **`loadFeedPage` in `catalog/feed.ts`**. Change the matching count and
row predicates together. Channel takes precedence over tag.

For example, `parts/nav-controls/handlers.js` posts to `/api/feed/politics`.
`handlePoliticsPreference` saves the session preference. On reload and later
pages, only authenticated All applies `showPolitics: false`. Compare baked
cards, totals and the next API page with guest, tag and channel results.

`parts/feed-card-pager/handlers.js` replaces `cards` on pagination. Polling
`/api/status` instead calls `part.set` with `patchCardStatusUpdates`. Its state
handler updates the backing cards first, then replaces only affected nodes
using `cardHtml` from `parts/feed-card-pager/template.js`. **DOM updates belong in
`handlers.state`**. See [part contracts](frontend-parts.md) and
[baked state](server-bakers.md). **Check:** `http-download-feed`,
`http-html-media`, `frontend-browser` (history and targeted updates).

See [feed ordering and API behavior](server-runtime.md#api-request-flow)
and [open tasks](tasks.md).

## Where to start a change

| Change | Start in `src/` | What to verify |
| --- | --- | --- |
| Guest access | `lib/guest-access.ts`, `handlers/video.ts`, `catalog/feed.ts` | Hidden channels, status and direct media access: `http-html-media`, `http-download-feed` |
| Feed filter | `catalog/feed-tags.ts`, `catalog/feed.ts`, `handlers/api-feed.ts` | Initial and paged results, counts, politics preference: `http-download-feed` |
| Job type | `queue/types.ts`, `queue/schema.ts`, `queue/repository.ts`, `queue/dispatcher.ts` | Migration, claims, invalid payloads: `worker-queue-migration`, `worker-queue`, `worker-runtime` |
| Worker limits | `handlers/admin/worker.ts`, `queue/limits.ts`, `queue/consumer.ts` | Validation, pause and resize: `http-authorization-admin`, `worker-runtime` |
| File format | `storage/paths.ts`, `downloader/`, `infrastructure/ytdlp.ts`, `infrastructure/ffmpeg.ts` | Output, remux and redirects: `worker-downloader`, `audio-remux`, `http-html-media` |
| Cleanup | `storage/disk.ts`, `catalog/shorts-cleaner.ts` (poll), `lib/shorts-cleaner.ts` (DB/files), `queue/admin.ts` | Active files and partial deletion: `shorts-cleaner`, `worker-runtime`, `http-authorization-admin` |
| Browser queue | `static/js/media-queue.js`, `parts/media-queue/`, `parts/feed-card-pager/` | Remove and re-add during polling: `frontend-browser` |
| Admin section | `pages/admin.ts`, `parts/admin-page/`, `parts/admin-worker/` | Authorization, single mount, failed save and retry: `http-authorization-admin`, `frontend-browser` |
