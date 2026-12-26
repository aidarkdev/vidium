# Server Runtime

This document describes how vidium requests are served in production and how nginx and Node.js split responsibility. Frontend part contracts live in `docs/frontend-parts.md`.

## Runtime Boundaries

- nginx is the public HTTP entrypoint.
- The pinned Node.js runtime under `<app>/runtime/node` runs `src/server.ts` on the fixed private endpoint `127.0.0.1:3000`.
- nginx proxies application routes to Node.
- nginx serves public static/browser modules directly.
- Node authorizes protected media requests, then nginx serves media files via `X-Accel-Redirect`.

## Public URL Ownership

nginx owns these public URL prefixes:

```nginx
location /static/ { ... }
location /engine/ { ... }
location /parts/ { ... }
location /protected_media/ { internal; ... }
```

Node owns application routes and API routes that are not matched by nginx static aliases.

`HOST=127.0.0.1` and `PORT=3000` are required runtime invariants, not operator tuning
knobs. Application startup rejects other values so the Node listener cannot silently diverge
from nginx's `proxy_pass` targets.

For application rate limits, Node trusts only `X-Real-IP`, and only when the socket peer is local nginx (`127.0.0.1`, `::1`, or `::ffff:127.0.0.1`). Direct requests to Node are keyed by the socket address and cannot spoof proxy headers. Do not fall back to the first `X-Forwarded-For` value: nginx may preserve a client-supplied value there.

## nginx Locations

The active nginx site config must declare the download rate-limit zone in the `http` context. A site file included from nginx's `http` context may place it immediately before the `server {}` block:

```nginx
limit_req_zone $binary_remote_addr zone=download_requests:10m rate=5r/m;
limit_req_zone $binary_remote_addr zone=play_requests:10m rate=10r/m;
```

The active site config must also contain these locations inside the `server {}` block. The exact download location applies the shared per-IP limit and takes precedence over the generic `location /` proxy.

```nginx
location = /api/download {
    limit_req zone=download_requests burst=4 nodelay;
    limit_req_status 429;
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
}

location = /api/play {
    limit_req zone=play_requests burst=9 nodelay;
    limit_req_status 429;
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
}

location /static/ {
    alias /path/to/vidium/deploy/static/;
    add_header Cache-Control "public, max-age=31536000, immutable" always;
    try_files $uri =404;
}

location /engine/ {
    alias /path/to/vidium/deploy/engine/;
    add_header Cache-Control "public, max-age=31536000, immutable" always;
    try_files $uri =404;
}

location /parts/ {
    alias /path/to/vidium/deploy/parts/;
    add_header Cache-Control "public, max-age=31536000, immutable" always;
    try_files $uri =404;
}

location /protected_media/ {
    internal;
    alias /path/to/vidium/media/;
}

location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

Replace `/path/to/vidium` with the deployed app directory. In `scripts/setup/apply-host-config.sh`, shell escaping is required inside heredocs, so `try_files $uri =404;` appears as `try_files \$uri =404;` there.

The download limit accepts an initial burst of five requests per IP, then replenishes capacity at five requests per minute. nginx returns `429 Too Many Requests` before the request reaches Node when the limit is exceeded. The limit applies to authenticated and guest callers alike; do not key it from a guest-controlled cookie.

The play endpoint accepts a burst of ten requests per IP and then replenishes at ten per minute. Node additionally permits 30 play requests per actor per hour and records at most one play for the same user/IP, video, and media kind during that hour. Counts are stored as two bounded aggregate rows per video rather than an append-only event stream.

## Static Frontend Assets

Production browser assets live under `<app>/deploy/`, prepared by `scripts/prepare-static.ts`. Each file gets a content hash in its filename (e.g. `core.e49da54c.js`). Node reads `deploy/asset-manifest.json` at startup and emits hashed URLs in HTML via `assetUrl()`.

- Logical path `/engine/core.js` → hashed file under `deploy/engine/`.
- `/parts/<name>/index.js`, `template.js`, `handlers.js` → hashed files under `deploy/parts/<name>/`.
- `/static/` CSS, icons and shared browser modules → hashed files under `deploy/static/`.
- `/parts/<name>/baker.ts` stays in `src/parts/` — server-only, never deployed to `deploy/`.

nginx serves `deploy/` with `Cache-Control: public, max-age=31536000, immutable`. When content changes, the hash (and URL) changes, so browsers fetch fresh files.

**Local development:** without `deploy/asset-manifest.json`, the server falls back to unhashed logical paths (`/engine/core.js`, etc.). Point nginx at `src/` for local static serving, or use a one-off `prepare-static` + copy to `deploy/` to test production URLs.

If a hashed asset returns 404, restarting Node will not fix it — run `scripts/deploy-static.sh` or check nginx aliases point to `deploy/`.

`/static/js/media-queue.js` owns the browser queue (`vidium:media-queue:v1`).
The feed and queue panel keep the newest entry per media kind and public UID.
After `/api/status` returns, the panel rereads storage and updates only pending
entries whose `addedAt`, optional `entryId` and status still match the request.
New entries get a random ID so re-adding within the same millisecond is safe.
If storage fails, the panel keeps the last known list and continues polling
pending entries. An accepted download stays active. Roll back the assets and manifest
together without clearing the queue.

Verify static module delivery after nginx changes:

```bash
curl -I https://example.com/engine/core.<hash>.js
curl -I https://example.com/parts/feed-page/index.<hash>.js
```

Expected result: HTTP 200, `cache-control: immutable`, not proxied Node 404. Use the current hash from `deploy/asset-manifest.json`.

## Node Router

`src/server.ts` declares routes in a `RouteConfig[]` and registers them with `Router`:

- Auth: `/login`, `/register`, `/logout`, `/lang/:code`
- Feed: `/`, `/feed`, `/feed/:tag`
- Channel/admin: `/channel/:id`, `/admin`
- Player pages: `/v/:id`, `/a/:id` (`:id` is the public video `uid`, not the internal YouTube id)
- Authorized media entrypoints: `/media/v/:id`, `/media/a/:id`, `/t/:id` (same public `uid`; Node resolves to on-disk `{youtube_id}.*` files)
- API: `/api/download`, `/api/sidebar/mode`, `/api/channel`, `/api/video`, `/api/channel/display-name`, `/api/channel/tags`, `/api/channel/auto-download`, `/api/channel/guest-visible`, `/api/channel/rss-enabled`, `/api/channel/reorder`, `/api/tag/reorder`, `/api/tag/delete`, `/api/admin/...`, `/api/status`, `/api/feed/cards`

Handlers should remain the HTTP boundary: request/response, session, params/forms, redirects, status codes. Page HTML handlers should call one page renderer and should not manually load page data from the DB. Server-side part bakers handle page data loading and state building.

## Authorization

Authentication is session-based. Authorization is role-based with two roles:

- `user` — default for new registrations.
- `admin` — can use administrative UI and mutation endpoints.

Handlers own authorization decisions. Page renderers and bakers receive already-authorized context and must not decide whether the request is allowed.

Use the shared helpers by route type:

- HTML pages that require login: `requireSession(req, res)`.
- HTML pages that require admin: `requireAdmin(req, res)`.
- Public-capable HTML pages: use optional session lookup in the handler, then enforce guest channel/video access before rendering.
- JSON APIs that require login: `requireSessionApi(req, res)`.
- JSON APIs that require admin: `requireAdminApi(req, res)`.
- Public-capable JSON APIs: use optional session lookup in the handler, then filter unauthenticated responses to guest-visible channels.

`GET /admin` uses `src/handlers/admin.ts` (guest redirect to `/login`, user
403, admin 200 HTML). The JSON handlers below live in `src/handlers/admin/`.
All require admin (guest 401, user 403). GET takes no body and skips CSRF;
POST checks Origin before reading the [JSON fields](#api-request-flow).
Success is 200 with `ok: true` plus the fields shown unless noted.
See also [Cinema](#private-cinema) for its separate admin handlers.

| Method and path under `/api/` | Module / export | Response fields and exceptions |
| --- | --- | --- |
| POST `channel` | channels / `handleAddChannel` | `status` (`added` with `channelId`, or `exists`) |
| POST `channel/display-name` | channels / `handleSetChannelDisplayName` | `saved` |
| POST `channel/tags` | channels / `handleSetChannelTags` | `saved`, normalized `tags` |
| POST `channel/auto-download` | channels / `handleSetChannelAutoDownload` | `saved`, `type`, `enabled` |
| POST `channel/guest-visible` | channels / `handleSetChannelGuestVisible` | `saved`, `enabled` |
| POST `channel/rss-enabled` | channels / `handleSetChannelRssEnabled` | `saved`, `enabled` |
| POST `channel/live-enabled` | channels / `handleSetChannelLiveEnabled` | `enabled`, `actualHeight`; 404 missing channel |
| POST `admin/live/settings` | channels / `handleSetLiveSettings` | `maxHeight` for the next start or switch |
| POST `channel/reorder` | channels / `handleReorderChannel` | `moved` |
| POST `tag/reorder` | channels / `handleReorderTag` | `moved` |
| POST `tag/delete` | channels / `handleDeleteTag` | `deleted`, `tag` |
| POST `video` | media / `handleAddVideo` | `status` (`exists`, or 202 `queued` with `youtubeId`, `jobId`) |
| GET `admin/video/job/:id` | media / `handleVideoJob` | [Metadata status](#manual-video-registration); 400 invalid ID, 404 missing or non-metadata job |
| POST `admin/video/files/delete` | media / `handleAdminDeleteVideoFiles` | `videoDeleted`, `audioDeleted`; 409 busy, 500 file error |
| POST `admin/video/delete` | media / `handleAdminDeleteVideo` | `videoDeleted`, `audioDeleted`, `videoRemoved`, `jobsRemoved`; 409 busy, 500 file error |
| POST `admin/job/delete` | media / `handleAdminDeleteJob` | `deleted`, `resetStatus`; 409 busy |
| POST `admin/video/status/reset` | media / `handleAdminResetVideoStatus` | `jobsRemoved`, `resetStatus`; 404 missing video, 409 busy |
| GET `admin/worker-limits` | worker / `handleWorkerLimits` | `limits`, `processing` |
| POST `admin/worker-limits` | worker / `handleSetWorkerLimits` | `limits`, `processing` |
| POST `admin/shorts-cleaner` | worker / `handleSetShortsCleaner` | `enabled` |
| POST `admin/user/role` | users / `handleAdminSetUserRole` | `saved`; 403 self-demotion |

Guest-visible routes:

- `GET /`, `/feed`, `/feed/:tag` render every catalog card from channels with `guest_visible = 1`, regardless of media readiness. The sidebar shows an All link, guest-visible channels, and tags that have catalog cards on those channels. Guest requests to `/feed/ready` or `/feed/manual` redirect to `/feed`.
- `GET /channel/:id` renders only when the channel has `guest_visible = 1`.
- `GET /v/:id`, `/a/:id`, `/media/v/:id`, `/media/a/:id` are public only for videos in guest-visible channels and only when the requested media kind is `ready`. `:id` is the public `uid`.
- `GET /t/:id`, `GET /api/status`, and `GET /api/feed/cards` are public only for guest-visible channel data. Client APIs use `uid`, not `youtubeId`.
- `POST /api/download` allows guests to queue video or audio for videos in guest-visible channels. The endpoint is idempotent for media already queued, downloading, or ready and is rate-limited by nginx per client IP.

Authenticated user routes:

- Full feed/channel/player pages, including private channels and non-public tags.
- Authorized media entrypoints for private or not-yet-public media: `/media/v/:id`, `/media/a/:id`, `/t/:id`.
- `POST /api/download` for video or audio, subject to the same nginx per-IP rate limit.
- `POST /api/sidebar/mode`, `POST /api/feed/politics`

The frontend may hide admin controls for non-admin users, but UI hiding is not authorization. Backend guards are authoritative so console/Postman calls cannot bypass role checks.

## HTML Page Request Flow

For a page request such as `/feed`:

```text
browser -> nginx location / -> Node src/server.ts -> route handler
handler -> optional session / choose viewer mode and lang / pass params
page renderer in src/pages/* -> server-side baker in src/parts/*/baker.ts
baker -> DB/API data -> state
page renderer -> renderPartPage -> HTML shell + __BAKED__ + mount scripts
Node -> nginx -> browser
browser -> imports /engine/core.js and /parts/... modules through nginx aliases
engine -> mount(part, { id, microState }) -> part template creates DOM
```

## API Request Flow

nginx proxies API requests to Node. JSON POST handlers check required sessions
and roles before CSRF, then read the body. A mismatched Origin returns 403;
an absent Origin is accepted. `readBody` closes the connection above 8192 bytes.
Within that limit, `readJsonObject` returns HTTP 400 `invalid json` for empty
or malformed JSON and `invalid request` for non-objects, including arrays and
`null`. Fields are scalars. Extra keys are ignored except on **exact** routes.
Invalid fields return 400 `invalid request` unless noted below.

| POST path under `/api/` | Access | Required fields and exceptions |
| --- | --- | --- |
| `download`, `play` | Guest-visible or session | Public `uid`; `type` (download) or `kind` (play): `video` or `audio` |
| `sidebar/mode` | Session | `mode`: `channels` or `tags` |
| `feed/politics` | Session | **Exact** boolean `showPolitics` |
| `live/heartbeat` | Session | **Exact** booleans `page` and `playing`; positive safe integer `generation` required only when playing |
| `live/switch` | Session | **Exact** safe integer `channelId` > 1 |
| `live/check` | Session | **Exact** safe integer `channelId` > 1 |
| `channel` | Admin | Channel `url` (`invalid channel URL …`); optional strings `tags`, `displayName` default to empty when omitted or null |
| `video` | Admin | Video `url` (`invalid YouTube video URL`) |
| `channel/display-name`, `channel/tags` | Admin | Integer `channelId` > 1 and string `displayName` or `tags`, respectively |
| `channel/guest-visible`, `channel/rss-enabled`, `channel/auto-download` | Admin | Integer `channelId` > 1 and boolean `enabled`; auto-download also requires `type`: `video` or `audio` |
| `channel/reorder`, `tag/reorder` | Admin | Integer `channelId` > 1 or normalized `tag`, respectively; `direction`: `up` or `down` |
| `tag/delete` | Admin | Normalized `tag` |
| `admin/video/files/delete`, `admin/video/delete`, `admin/video/status/reset` | Admin | Valid `youtubeId` |
| `admin/job/delete` | Admin | Positive safe integer `jobId` |
| `admin/user/role` | Admin | Integer `userId` and `role`: `admin` or `user` |
| `admin/shorts-cleaner` | Admin | **Exact** boolean `enabled` |
| `channel/live-enabled` | Admin | **Exact** safe integer `channelId` > 1 and boolean `enabled` |
| `admin/live/settings` | Admin | **Exact** numeric `maxHeight`: 360 (default) or 480 |
| `admin/worker-limits` | Admin | **Exact** integers `media_slots`, `thumbnail_slots` (0–3), `ytdlp_limit` (1–4) |
| `admin/cinema/video`, `admin/cinema/video/delete` | Admin | **Exact** nonempty trimmed `title` (≤300 characters) or public `uid`, respectively (`invalid_input` for field errors) |

Examples:

- `POST /api/download` accepts `{ uid, type }`, resolves the internal `youtube_id`, and queues `none` or `expired` media. It also repairs `queued` or `downloading` media with no active job. `ready` stays unchanged. Guests and authenticated users may request video or audio; guest requests are limited to guest-visible channels. A manual request promotes an existing pending job of the same kind and YouTube ID, including a pending retry, without adding a duplicate. The worker retains ownership of processing jobs. Lookup, promotion or insertion and the corresponding status write share a short SQLite write transaction.
- `POST /api/sidebar/mode` stores the feed sidebar mode in session data.
- `GET /api/status?ids=...` returns current DB media statuses for polling (comma-separated public `uid`s).
- `GET /api/since` was retired after the browser switched to pagination and no external clients were identified. It returns 404 even with a session. Refresh with `GET /api/feed/cards?page=1` and read `cards` from the response. There is no `t` cutoff. Ordering is unchanged: newest first by date then `created_at` for All, channel and custom tags; `created_at` then date for manual; `ready_at` for ready video or audio.
- `GET /api/feed/cards?...` and the initial feed/channel pager use `loadFeedPage` in `src/catalog/feed.ts`. Both return 42 cards per full page, exclude marked Shorts, and prioritize channel over tag. Only the authenticated All page applies `showPolitics = false`. Guest API requests for `ready` or `manual` use the public All feed. The shared card projection omits `youtubeId` and `chapters`; single-video reads include both for server use and the player receives chapters.
- `POST /api/channel` saves a new channel, its tags and its initial `crawl_channel` jobs in one SQLite transaction. The root crawl is queued first; only an explicit `/streams` URL adds a second crawl. A failed write rolls back the entire addition so the same request can be retried. An existing channel returns `exists` without changing tags or jobs.
- `POST /api/channel/rss-enabled` stores whether the worker should include a channel in periodic RSS polling. Initial explicit channel crawling is unaffected.
- `POST /api/admin/shorts-cleaner` accepts only `{ "enabled": true|false }` from an admin with same-origin CSRF validation. The global checkbox on `/admin` controls an independent, default-off worker cleaner; it does not change mixed channel RSS discovery or restore previously hidden videos.

## Live channel discovery

`GET /live` requires a session. The feed pins its link below Cinema outside
the sortable channel list. The page bakes the same enabled channels as the
API. On visible mount, return to the tab and every 15 seconds while visible,
it reads the list and sends a page-only heartbeat. Hiding or destroying the
page cancels both requests and the interval. Active players poll status every
three seconds and follow generation changes until a local Stop.

`POST /api/live/heartbeat` checks the session and standard Origin guard. Each
true flag refreshes its own shared timestamp in `live_state`; false leaves it
unchanged. Returns `{"ok":true}`. No player process starts. Send every 15 seconds
while visible with `page: true, playing: false`. Separately, while watching or
waiting for startup/recovery send `{"page":false,"playing":true,"generation":7}`
every 15 seconds. Playback requires a fresh worker, enabled channel, matching
generation and `starting`, `live` or `reconnecting`. Otherwise 409
`stale_generation`; a simultaneous page heartbeat still counts.

`GET /api/live/channels` requires a session and returns uncached `{ok, channels}`.
Each enabled channel has `id`, `name`, `status` (`unknown`, `checking`, `live`,
`offline`, `error`), nullable `title` and nullable `checkedAt` (last result in
Unix milliseconds). `current` is 1 only for the shared channel when `live_state`
is live and `worker_fresh_until` is in the future, otherwise 0. Discovery
status alone does not imply a shared broadcast. Reading the list never refreshes activity.

`POST /api/live/check` requires a session and the standard Origin guard. It
refreshes page activity and clears the selected channel's cached result,
including `live`, so the existing worker can check it. An in-progress check
continues. The response is 202 `{ok:true}`, 404 for a missing or disabled
channel, or 429 within 15 seconds per user and channel. This limit is separate
from switching. The browser polls the list while the result is pending.
Playback continues during the check; new selections of that channel wait
for its result.

The initial page and each list response include a boolean `pending` per
channel. The server marks unknown results, checks in progress and results
due for discovery (see below). On visible entry or return the page sends its
heartbeat immediately, before requesting the list. Pending rows show a
check in progress and disable switching until confirmed. While any result
is pending the visible page rereads the list every three seconds without
additional heartbeats. The regular 15-second refresh resumes on its own
once the results are fresh. Hiding the tab cancels both schedules.

The queue worker polls `catalog/live-discovery.ts` on startup and every two
seconds. A single sweep checks channels sequentially while page activity is
less than 60 seconds old. Discovery creates no queue rows. It selects unchecked
channels first, then the oldest `offline`, `error` or `live` result at least
five minutes old. It skips a cached `live` result while the shared player
is `starting`, `live` or `reconnecting` on that channel and `worker_fresh_until`
is in the future. Starting a new source validates the stored video ID.
A confirmed end returns the channel to the offline schedule. The dedicated
`discovery` executor holds its slot for the
flat `/streams` listing and optional confirmation of active candidates, each
bounded by the metadata timeout. Before confirmation it checks activity and
ownership again. A disabled channel loses its cache row; late writes require
the original check. After five minutes the API reports abandoned checks as
errors. Startup recovers interrupted checks under the worker lock. Shutdown
waits for the current check and prevents another claim.

## Queue scheduling

`src/queue/types.ts` pairs each job type with its payload. `enqueue` accepts
`{ channelId, url }` for crawls and `{ youtubeId }` for downloads. Metadata jobs
also carry `{ youtubeId }` but go through `requestMetadata` for deduplication.
These producer types do not validate stored JSON; the dispatcher parses it at runtime.

One `vidium-worker` runs three independent consumers of the same SQLite queue:

| Consumer | Job types | Limit |
| --- | --- | --- |
| Catalog | `crawl_channel`, `fetch_metadata` | One job, `catalog` executor |
| Media | `download_video`, `download_audio` | `media_slots` (0–3, default 1), including remux and chapters |
| Thumbnail | `download_thumbnail` | `thumbnail_slots` (0–3, default 1), HTTP fetch only |

`GET /api/admin/worker-limits` returns an uncached snapshot, for example
`{"ok":true,"limits":{"media_slots":1,"thumbnail_slots":1,"ytdlp_limit":2},"processing":{"catalog":1,"media":1,"thumbnail":0}}`.
`processing` counts jobs, including those waiting for a permit or finishing other steps.
It is not a process count. Use **Refresh status** on `/admin` to reload saved values
and counts. POST the complete `limits` object directly (no wrapper) to the same URL;
the response has the same shape. Both require an admin session (401 guest, 403 user);
POST requires same-origin CSRF validation (403). Only the three integer fields are
accepted (400 otherwise). SQLite saves them in a single UPSERT of `worker_limits`
row 1. `ytdlp_limit` is 1–4, default 2. No environment overrides.

Before claims at startup and every two seconds the worker reads the limits. An
absent row means 1/1/2. Read errors retain the last valid snapshot, including
zeroes; without one no group claims jobs. Zero pauses only new claims in that
group. Requests still queue. Lowering limits lets existing jobs finish. Raising
them fills available slots at the next successful poll.

Each free slot claims one eligible row atomically using `UPDATE ... RETURNING`.
`worker-queue` checks both priority paths with `EXPLAIN QUERY PLAN` on 10,000
mixed downloads plus a crawl, before and after upgrade. Expect an ordered search
using `idx_jobs_catalog`, `idx_jobs_media` or `idx_jobs_thumbnail`, with
`idx_jobs_status` for running download conflicts and `idx_jobs_active_youtube`
for active job lookup. No full jobs scan or temporary sort is needed.
Completion immediately checks the group again. Empty or blocked queues wait for
a completion or the next poll. Media claims skip IDs already processing audio or
video, protecting both final files, `.part`, fragments, `.ytdl`, `.remux` and chapter
updates. Thumbnails have a separate per-ID namespace. Blocked jobs retain their
attempts and priority. Each group's slots share one priority counter.
No transaction on the application database spans network requests or subprocesses.
`src/queue/consumer.ts` schedules groups and protects claimed download IDs for
both cleaners until execution settles. `src/queue/dispatcher.ts` validates the
payload, routes a single job and records its outcome, leaving successful metadata
completion to catalog ingestion. Stored crawl URLs must pass the same YouTube
channel parser as new submissions before reaching yt-dlp.
`src/worker.ts` binds each media slot to the
same yt-dlp executor for downloads and chapters. Single-job runs and background
drains use the same scheduler and dispatcher.

Manual video and audio downloads and `fetch_metadata` have priority
10. Existing jobs, crawls, thumbnails and automatic downloads start at 0. Within each
priority, the oldest `created_at` then lowest `id` starts first. After five consecutive
high-priority starts each consumer prefers one ordinary job. If none is waiting it keeps
serving high-priority jobs and checks again before each start. Retries count as starts;
discarded Shorts do not. Restart clears the independent counters, preserving job priorities.

On a media failure, the worker commits the job outcome and the matching video or
audio status together in `BEGIN IMMEDIATE`. A pending retry stays `queued` in
`/api/status` so the card keeps polling. The last failure resets that kind to
`none` only when no other active job owns it. The worker checks the claimed
resource against the payload and skips marked Shorts and already `ready` media.
Only SQLite writes roll back together. Network calls, file publication and audio
remux happen outside this transaction. The worker publishes `ready` before
best-effort chapter lookup; a chapter failure still completes the job.

Only worker processes invoke yt-dlp and read its cookie file setting. The HTTP
process does not import the process or yt-dlp adapters.

### yt-dlp executors

The worker creates executors on demand. `catalog` runs channel crawls and
`fetchMeta`; `media-1` through `media-3` run video, audio and chapter requests.
Chapters use the same executor as the download. Each serializes calls until
subprocess cleanup completes, including timeout and error paths. A shared FIFO
admits the oldest runnable call up to `ytdlp_limit`; a busy executor cannot
reserve a permit for its next call. The `discovery` slot uses `discovery.txt`
and runs independently of catalog and media capacity. It adds at most one
yt-dlp process above `ytdlp_limit` in the queue worker. Including the separate
live playback worker, the combined maximum is `ytdlp_limit + 2` at steady state.
This is an in-process guarantee: run only one worker. RSS, thumbnails and FFmpeg
do not acquire an executor.

With a configured proxy, explicit `proxy_connection_failed` diagnostics pause new
catalog, media and discovery claims and queued yt-dlp calls for 5 seconds. One call probes
after the pause. A partial crawl can still publish entries while reporting a
proxy failure. Repeated tunnel failures double the delay up to 60 seconds.
An inconclusive probe (e.g. unavailable cookies or a missing executable) repeats
the current delay. Success or a remote rejection resets it. Generic network and individual video
errors do not open the circuit. Normal three-attempt job retry rules still apply;
chapters remain best effort. RSS and thumbnails continue. Shutdown releases the
cooldown for already claimed steps while retaining the process limit.

yt-dlp runs with `--ignore-config` so local configuration cannot introduce a
shared cookie jar. With empty `YTDLP_COOKIES` there is no cookie argument or
cookie file access. Otherwise the configured path is a read-only seed. Each slot
gets a stable writable `<slot>.txt` under `ytdlp-cookies/` next to the database.
Each call prefers its own verified jar, then a snapshot of a verified idle peer's jar,
then the seed. Selection and atomic copying finish before yielding to another
executor. A busy peer is excluded until child cleanup and fingerprinting finish.
The worker checks the Netscape header and seven tab-separated fields of every
cookie, including `#HttpOnly_` entries. At least one cookie is required.
This verifies structure, not whether the remote session is still valid.

`seed.sha256` records the last valid seed generation. A new valid seed invalidates
older copies, even if it disappears before another slot runs. Each private
`.txt.sha256` binds the jar to that generation at initialization and after a
successful process run. Missing or malformed seeds do not invalidate working
copies. Without a usable jar or seed the call fails with a fixed diagnostic
rather than silently running anonymously.

### Standalone live worker (stage 07)

`src/live-worker.ts` remains a manual staging entry point. Run it only in the
[isolated test environment](live/02-source.md#как-повторить) with a local
SOCKS5 proxy. For socket activation use the separate service below. The
canonical database path plus `.live-lock` excludes a second live worker
independently of `.worker-lock`. Keep both lock files in place. After a crash
verify that the old process group has exited before starting another worker.

The live process runs at most one additional yt-dlp outside the queue's
`ytdlp_limit` and cooldown. It uses `live.txt`, `live.txt.sha256` and
`live-seed.sha256` in the same private cookie directory. Neither worker may
borrow a jar from the other. Rotate the seed atomically and leave it available
until both workers have observed it. Stop both workers before removing jars.

Each accepted change increments `live_state.generation` in SQLite and samples
the saved height limit. `starting` becomes `live` once the buffer can serve a
keyframe. If the buffer loses its last usable keyframe the status returns to
`starting` until viewers can join again. Existing viewers stay connected.
Repeat selections of the same broadcast renew activity for 60 seconds without
restarting the source. A new selection after expiry or with a different
discovered video ID starts a new generation, even on the same channel.
The worker checks ownership on data and every second, refreshing
`worker_fresh_until` for five seconds. A switch closes viewers immediately
and waits for child cleanup before starting the latest selection. The grace
period is 60 seconds from acceptance or the last playback heartbeat. Page
activity does not extend it. Inactivity and shutdown leave `idle`.
Source recovery and terminal states are described below. See the
[command interface and verification](live/07-worker.md#результат).

### Live recovery (stage 10, staging only)

The worker pins the discovered video ID, or obtains it on the first resolution
when absent. Each retry fetches fresh metadata for that ID through the live
yt-dlp executor. Only matching `post_live` or `was_live` metadata confirms
`ended`. The same transaction marks the channel offline unless discovery has
already found another broadcast. EOF, a refused URL, a proxy failure or a
stalled FFmpeg starts recovery. The one-second watchdog allows 22 seconds for
live metadata on each attempt, then 20 seconds for a usable keyframe and
20 seconds between complete fragments thereafter.

Before restarting FFmpeg the input gateway retries the same playlist or segment
GET up to twice after 250 and 750 ms for temporary transport errors and HTTP
500/502/503/504. Each attempt has at most 12 seconds; all attempts and delays
share 20 seconds, subject to the worker watchdog. Only complete bodies reach
FFmpeg. A future `Retry-After` on 429/503 defers worker recovery instead;
if the requested pause is at least 60 seconds the worker stops with `error`.

`reconnecting` increments the generation and preserves playback activity.
The old buffer closes and the worker waits for cleanup before retrying after
3, 6, 12 and 24 seconds. Startup and recovery have no aggregate deadline.
Playback heartbeats keep the worker active beyond one minute. The retry count
resets after at least four deliveries of complete fragments spanning 15 seconds
with a usable keyframe and no gap over 10 seconds. A batch counts once.
Exhaustion leaves `error`; a new selection can start the service again.
Only fixed failure categories and generations are logged. See the
[recovery stand](live/10-recovery.md#результат).

### Live transport (stage 08, staging only)

All routes require a session. `POST /api/live/switch` uses the standard Origin
guard and takes `{"channelId":2}`. Both the HTTP server and the worker inside
its selection transaction require an enabled channel with a live discovery
result with a non-future timestamp and no age limit (409 otherwise). The HTTP process permits
one eligible command per user across sessions every 15 seconds (429). This
in-memory limit resets on HTTP restart. Only this route connects to
`LIVE_SOCKET`. Missing configuration or transport failure gives 503. Commands
expire after five seconds. Success `{"ok":true,"generation":7}` acknowledges
selection; poll for readiness.

`GET /api/live/status` returns `{ok, generation, status, channelId, title,
actualHeight}` from SQLite. Inactive states (`idle`, `ended`, `error`) keep
the generation with null metadata. An expired worker lease reports `error`.
`GET /live/stream?generation=7` requires `live` and that exact generation
(409 otherwise). It returns `X-Accel-Redirect: /protected_live/7` to nginx.
The internal proxy passes the cookie to the worker. It checks generation
before writing and validates the session on join and every five seconds.
This leaves room for a five-second SQLite busy wait within the 15-second
disconnect target.
The worker disconnects on expiry, logout or session lookup failure. Already
delivered bytes can still play. Reconnect through the public route.

The [local stand](../scripts/live-transport.mjs) contains the tested nginx
location and temporary user unit settings. `src/live-service.ts` expects
systemd `Accept=no`, one listening Unix socket on fd 3 (`0600`, HTTP and
worker under the same account), `KillMode=mixed` and a private runtime
directory. Only the worker creates `${LIVE_SOCKET}.data` (`0660`). For
separate nginx users grant group traversal and data socket access only.
Never point nginx at the control socket. During a crash the internal proxy
may return 502 until the five-second lease expires. Keep request cookies
out of logs.

### Native HLS (stage 13, staging only)

The viewer selects MP4 (default) or native HLS locally. Only the mode is
saved in `vidium.live.playbackMode`. There is no autoplay or automatic
fallback. After Play and a fresh `live` status, HLS probes the playlist
before assigning the same URL to the video. Readiness retries every three
seconds with a 45-second startup deadline. Stop cancels the probe and
playback heartbeat. Both modes stop after three playback failures; 30 seconds
of uninterrupted playback resets the count. Status remains SQLite-only. A browser may require
another Play gesture; native Safari playback still needs device acceptance.

Authenticated GETs use these exact query forms (positive safe integers):

| URL | Internal suffix under `/protected_live/hls/` | Content-Type |
| --- | --- | --- |
| `/live/hls/index.m3u8?generation=7` | `7/index` | `application/vnd.apple.mpegurl` |
| `/live/hls/init.mp4?generation=7` | `7/init` | `video/mp4` |
| `/live/hls/segment.m4s?generation=7&seq=42` | `7/segment/42` | `video/mp4` |

Each request checks the public session (401), URL (400), live status and
generation (409). nginx forwards only the cookie to the data socket, which
rechecks access (403) and worker generation (409). Unknown sequences return
404; evicted ones return 410. Unavailable HLS returns 503, with `Retry-After: 3`
for an incomplete or unsuitable window. The nginx snippet maps a missing
HLS upstream to 503. Reads never select a channel or refresh activity.
Responses are whole objects with `Content-Length`, `no-store`, no ranges,
and a nine-second worker write deadline. Already delivered data may play
after logout. Each response references at most one fragment (3 MiB `mdat`
plus 256 KiB `moof`) or the smaller init/playlist.

Each generation shares MP4 box bytes. The HLS playlist needs at least six
continuous keyframe fragments spanning at least 15 seconds in the 30-second
ring. The fixed target is five seconds. A separate map pins up to 8 MiB
and 256 published fragments, including the current playlist. Removed
fragments stay available for their duration plus their longest published
playlist duration, measured from removal. When a replacement would exceed
the reserve, the old segments outside the new window begin their retention
period immediately. Retries return 503 without extending that period until
the new playlist fits.
Allow up to 16 MiB shared box data plus in-flight responses, socket buffers
and process overhead. See [measurements and open checks](live/13-hls-output.md).

### Installed live transport (stage 11)

[Host installation](deploy.md#shared-live-stream) uses
`scripts/setup/install-live.sh` and the nginx snippet `vidium-live.conf`.
The server drop-in and live unit set `LIVE_SOCKET=/run/vidium-live/control`.
The socket unit recreates `/run/vidium-live` (`vidium:vidium`, `0750`)
at boot. The same owner/group applies to `control` (`0600`) and
`control.data` (`0660`). `www-data` belongs to `vidium`; it cannot write
the directory or connect to `control`. The internal location passes the
session cookie, disables ranges, caching, proxy buffering and proxy temp
files, and closes upstream on client abort. A stale data socket cannot
activate anything. The next lock owner removes it.

`KillMode=mixed` gives Node up to 10 seconds to close responses and stop
children; systemd kills remaining cgroup members on main process exit or
timeout. There is no automatic service restart. Keep activation disabled
outside the stand pending stage 12.

### Manual video registration

`POST /api/video` requires an admin session, same-origin CSRF validation and a
valid YouTube URL in `{ "url": "..." }`. The catalog check and queue lookup or
insert run under `BEGIN IMMEDIATE`. Existing videos return 200
`{"ok":true,"status":"exists"}`. Otherwise the server returns 202
`{"ok":true,"status":"queued","youtubeId":"abcdefghijk","jobId":123}`.
Repeated submissions share a pending or processing job. No placeholder is inserted.

`GET /api/admin/video/job/123` requires an admin session and returns uncached JSON
with `ok: true` and `status`: `pending`, `processing`, `done` (plus `result`:
`added` or `exists`) or `failed` (plus `error: "metadata_failed"`). Invalid IDs
return 400, missing or other job types 404, guests 401 and non-admin users 403.
The form polls every two seconds while open. Closing it stops polling, not the job.

The worker checks the catalog again before fetching metadata outside SQLite.
Registration, a thumbnail for a new video only, and completion with the actual
result share the ingestion transaction. If RSS wins, its channel remains the source.
After three failed attempts a fresh submission creates a new job.

### Recovery

Before `resetStale()` the worker opens a separate SQLite file at the canonical
database path plus `.worker-lock` and takes `BEGIN EXCLUSIVE` with zero busy
timeout. A competing worker exits before recovery, polling or claims. This
connection holds no application data and does not lock the application database.
It stays open until all active work has settled. Process death releases the OS
lock even after `SIGKILL`. The file remains in place; its existence does not
indicate ownership. Never unlink or replace it while a worker may be running.
Killing only Node leaves detached process groups alive. Before restarting after
a crash, check that the unit's entire cgroup, including yt-dlp and FFmpeg, has
exited. The SQLite lock cannot prove that a file has no surviving writer.

Before the first claim the worker resets interrupted jobs once, then cancels pending
Shorts downloads. Interrupted jobs return to `pending` without consuming an attempt.
If interrupted during chapter lookup, a `ready` media status and a nonempty regular
file allow the worker to resume chapter lookup without downloading or remuxing again.
Missing files go through the normal download path. Empty regular destinations
are removed before yt-dlp starts so it cannot skip them on the last attempt.
For each non-Short video and audio status left at `queued` or `downloading`, the
worker restores `queued` if the matching job exists and `none` otherwise. A manual
download request can also recreate a missing job before the next restart.

### Administrative queue actions

- `POST /api/admin/job/delete` refuses `processing` jobs of every type. Deleting a
  pending or failed media job clears only its own queued, downloading or expired
  status, and only after the last active job for that kind and ID is gone. Deleting
  completed history never resets media.
- `POST /api/admin/video/delete` refuses any processing job for that YouTube ID.
  `POST /api/admin/video/files/delete` and `POST /api/admin/video/status/reset`
  conflict only with running video or audio downloads for the ID.
- File deletion also clears a stale `ready` status when the file is already missing
  (`ENOENT`) and no matching download is pending or processing. `videoDeleted` and
  `audioDeleted` report actual removals only, so they remain false for missing files.
- These conflicts return HTTP 409 `{"error":"job_processing"}` before changing
  rows or files. Refresh the admin page after the job finishes. The server serializes
  checks and mutations with worker claims using `BEGIN IMMEDIATE`. File actions
  perform up to two synchronous local unlinks under that lock. SQLite cannot undo
  an unlink: if the second file fails, the video row is retained for retry and
  the first file's status is cleared unless a pending job still owns it.

## Optional YouTube Shorts cleaner

When enabled, the worker checks each RSS-enabled channel with a valid `UC…` ID at startup and every 30 minutes thereafter. It reads YouTube's **unofficial** generated Atom feed at `playlist_id=UUSH` plus the channel ID without `UC`. This feed is not a guaranteed API: it exposes roughly 15 recent items and can return 503 (or other failures). Historical Shorts that never appear there may remain in the catalog. Failed, malformed or mismatched responses do not classify videos; absence from a successful feed never clears a classification.

Confirmed channel-source Shorts retain their DB row and first UTC `short_marked_at` timestamp. Only rows with a NULL marker appear in feeds, counts, status, player, download, thumbnail and protected media routes, even while the switch is off. The cleaner cancels pending downloads, including restored jobs at worker startup. Processing jobs finish normally.

File cleanup covers the first 14 days after marking, regardless of publication date. Repeated detections and pauses never extend this window. With eligible IDs the cleaner scans `videos/`, `audio/` and `thumbs/` once each, removing owned files including temporary outputs. Only successful IDs have their media statuses reset. Failures are retried within the window; remaining files may need manual removal afterwards. Disabling the switch pauses checks and cleanup without restarting either service; re-enabling resumes at the next 30-minute tick (or worker startup).

## Protected Media Flow

All four kinds share `MEDIA_DIR`. The filesystem root is never part of an
internal redirect. Cinema uses the public UID; downloaded files use the source ID.

| Kind | Relative file | nginx `X-Accel-Redirect` |
|---|---|---|
| Video | `videos/<youtubeId>.mp4` | `/protected_media/videos/<youtubeId>.mp4` |
| Audio | `audio/<youtubeId>.m4a` | `/protected_media/audio/<youtubeId>.m4a` |
| Thumbnail | `thumbs/<youtubeId>.jpg` | `/protected_media/thumbs/<youtubeId>.jpg` |
| Cinema | `cinema/<uid>.mp4` | `/protected_media/cinema/<uid>.mp4` |

### Private Cinema

Cinema has its own `cinema_videos` table (`uid`, `title`, `created_at`) and no
channel row, worker job, play statistics or guest visibility. Existing YouTube
queries and cleanup remain unchanged. Readiness is not stored in SQLite.

- `GET /cinema?page=N`: authenticated catalog, 42 entries per page, sorted by
  `created_at DESC, uid DESC`. Out-of-range pages clamp to the last page.
- `GET /cinema/v/:uid`: authenticated existing player, 404 unless the file is ready.
- `GET /cinema/media/:uid`: 404 for guests, unknown records or unavailable files;
  otherwise `video/mp4`, `Cache-Control: no-store`, and
  `X-Accel-Redirect: /protected_media/cinema/<uid>.mp4`.
- `POST /api/admin/cinema/video`: admin + existing same-origin CSRF guard,
  `{ "title": "..." }`, trimmed nonempty title up to 300 characters, returns 201
  with UID and expected path. Duplicate titles are allowed.
- `POST /api/admin/cinema/video/delete`: same guard, `{ "uid": "..." }`;
  removes precisely `<uid>.mp4` and `<uid>.mp4.part`, then the DB row. Missing
  files/record are successful retries; real filesystem failures return JSON 500
  and retain the row, including after a partial deletion. This is not a
  filesystem/SQLite transaction.

Both APIs reject malformed input and unexpected fields with 400, use the current
8 KiB body limit, and never accept file bytes or paths. Paths are shown only to
admins, including in baked JSON. Each catalog read checks only its bounded page;
the media endpoint checks again before redirecting. Only nonempty readable regular
final files count: symlinks, directories, empty files and `.part` do not.

The existing **internal** nginx alias covers Cinema; never add a public file alias
at `/cinema/`. Parent directories must be trusted, non-symlinked and not writable
by nginx/untrusted users. Node rejects file and cinema-directory symlinks, but
does not coordinate trusted SSH operators with nginx's later open. Removal after
the check can produce nginx 404; already-open transfers may finish. Orphan files
without a row cannot be served. No public sharing, thumbnail, audio, or `/api/play`
requests are made by the Cinema player; resume storage has its own namespace.

Raw media files are not public through `/media/` paths. The flow is:

```text
browser -> /media/v/:uid or /media/a/:uid or /t/:uid
nginx -> Node handler
Node -> require session (or guest-visible access)
Node -> resolve uid -> internal youtube_id
Node -> responds with X-Accel-Redirect: /protected_media/.../{youtube_id}.*
nginx -> internal /protected_media/ alias -> media file bytes
```

`src/storage/paths.ts` defines the layout for downloaders, cleanup, maintenance
scripts and the handlers in `src/handlers/{video,cinema}.ts`. Disk usage
(`src/storage/disk-status.ts`) is measured at `MEDIA_DIR`. Disk cleanup
(`src/storage/disk.ts`) and admin media deletion target video and audio only;
Shorts cleanup also removes thumbnails.

`/protected_media/` must be `internal` in nginx so clients cannot bypass Node authorization.

## Deployment Notes

The rsync deployment workflow lives in `docs/deploy.md`.

For a fresh host, `setup.sh` runs the dependency installer and then the host configurator. Together they create:

- runtime directories including `deploy/`
- the dedicated `vidium` service account, root-owned code/runtime, private `.env`/database, and group-readable media for nginx
- nginx site config with `/api/download` and `/api/play` rate limits, `/static/`, `/engine/`, `/parts/` aliases to `deploy/`, plus `/protected_media/`
- systemd units for `vidium-server`, `vidium-worker`, `vidium-live` socket/service and the `vidium-proxy-check` service/timer
- pinned Node.js and `yt-dlp` through `scripts/setup/install-dependencies.sh`

The worker handles `SIGTERM`/`SIGINT` by stopping timers and new claims, then waiting for all active consumers, RSS, Shorts and disk maintenance. Its unit uses `KillMode=mixed` with `TimeoutStopSec=30min`, so systemd signals the worker first and kills the whole control group only after the grace period. If a forced stop leaves jobs in `processing`, startup returns them to `pending` without consuming a retry. Thumbnails are written to a `.part` file and atomically renamed.

Do not rerun `setup.sh` or `scripts/setup/apply-host-config.sh` just to add the download rate limit or fix a missing `/engine/` or `/parts/` alias on an existing server. In particular, the generated nginx template must not replace a Certbot-managed site unless that replacement is intentional and `--force-nginx` is supplied. For targeted nginx changes, edit the active site config directly, then run:

```bash
sudo nginx -t
sudo systemctl reload nginx
```

Restart Node only for application code changes. Reload nginx for nginx config changes.
