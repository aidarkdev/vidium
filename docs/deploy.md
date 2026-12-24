# Deployment

vidium is deployed with rsync from a clean local checkout. The local machine builds the content-hashed browser assets and sends both server code and assets from the same verified commit. The VPS is not a Git checkout and does not need Git.

The supported bootstrap platform is Ubuntu 24.04 x86_64. Both `setup.sh` and `dev-env-setup.sh` reject other architectures before downloads or machine changes.

## CI/CD Branch Policy

`master` is the current primary CI/CD branch. GitHub Actions runs the `quality`
workflow for pull requests targeting `master` and for pushes to `master`.

Production deployment is also tied to `master`: `scripts/deploy.sh` and
`scripts/deploy-static.sh` require a clean checkout whose `HEAD` matches the
current `origin/master`, then require a successful GitHub Actions `quality`
check for that exact commit before changing the VPS. A different local branch
or revision must not be deployed through the supported scripts.

If the primary branch changes in the future, update the GitHub Actions workflow,
deployment scripts, and this documentation together.

## Runtime And Maintenance Files

The worker requires system `ffmpeg` on PATH for audio downloads. On an existing
host, install it with `sudo apt-get install --no-install-recommends ffmpeg` before
deploying the audio-remux code. Fresh setup installs it automatically. After
yt-dlp finishes, the worker stream-copies audio to a temporary regular MP4 with
faststart and atomically replaces the M4A before marking it ready. A remux failure
fails the job for the existing retry flow and removes the temporary output.
Existing ready files are not automatically converted.

The production app directory is `/opt/vidium`. Application services run as the dedicated unprivileged `vidium` account; code and the pinned runtime remain root-owned.

Files that should exist on the VPS for the application runtime and supported deployment/maintenance workflows:

- `src/`
- `setup.sh` and `scripts/setup/` for bootstrap and explicit runtime updates
- `scripts/check-proxy-status.ts`
- `scripts/runtime-inventory.sh`
- one-time migration scripts from `scripts/` when a release note tells you to run them
- `package.json`
- `.env`
- `data/`
- `media/`
- `cookies.txt` if `YTDLP_COOKIES` points to it
- `runtime/node` — pinned Node.js runtime installed by `scripts/setup/install-dependencies.sh` directly or through `setup.sh`
- `deploy/` — content-hashed browser assets and `asset-manifest.json`, built locally by `scripts/prepare-static.ts` and delivered by the deploy scripts
- `.deployed-revision` — commit SHA written after successful service and HTTP checks

`package.json` is needed for Node module mode because it contains `"type": "module"`. It is not used as an npm dependency manifest.

Files that are not needed for runtime:

- `node_modules/`
- `.git/`
- docs and development scripts, unless you want them available on the VPS
- TypeScript/Biome configs, unless you run checks on the VPS

Persistent files must not be overwritten or deleted by application deploys:

- `.env`
- `data/`
- `media/`
- cookies file used by `YTDLP_COOKIES`

## First Admin

New registrations receive the `user` role. After the first account is registered, grant admin role once from the VPS:

```bash
cd /opt/vidium
./runtime/node/bin/node --env-file=.env -e "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.env.DB_PATH); db.prepare('UPDATE users SET role = ? WHERE login = ?').run('admin', 'YOUR_LOGIN');"
```

Replace `YOUR_LOGIN` with the login used in vidium. Check roles:

```bash
./runtime/node/bin/node --env-file=.env -e "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.env.DB_PATH); console.log(db.prepare('SELECT id, login, role FROM users').all());"
```

After one admin exists, manage other admin roles from `/admin`.

## nginx Configuration Updates

Reload nginx only if its configuration changed:

```bash
nginx -t && systemctl reload nginx
```

When deploying API rate limits to an existing VPS, update the active nginx site config manually before reloading nginx:

- Add `limit_req_zone $binary_remote_addr zone=download_requests:10m rate=5r/m;` in the `http` context, immediately before the site's `server {}` block when using the generated site-file layout.
- Add the exact `location = /api/download` proxy from `docs/server-runtime.md`, including `burst=4`, `nodelay`, and `limit_req_status 429`.
- Add the `play_requests` zone and exact `location = /api/play` from `docs/server-runtime.md`.
- Run `nginx -t` before `systemctl reload nginx`.

Do not rerun `setup.sh` only to apply this nginx change.

## Updating Node.js Or yt-dlp

Runtime updates do not require reapplying host configuration. Review the upstream release, update the corresponding version and SHA256 in `scripts/setup/dependency-versions.sh`, deploy `scripts/setup/`, then run:

```bash
cd /opt/vidium
sudo bash scripts/setup/install-dependencies.sh
```

Restart `vidium-worker` after a yt-dlp update. Restart both `vidium-server` and `vidium-worker` after a Node.js update. The dependency installer does not write the vidium nginx site or vidium systemd units and does not modify UFW, `.env`, or persistent data directories.

## Migrating An Existing `/root/vidium` Install

Do not rerun `setup.sh` or `scripts/setup/apply-host-config.sh`: an existing Certbot-managed nginx file must be preserved. The host configurator refuses to replace an existing site unless `--force-nginx` is passed, and its generated template does not retain Certbot TLS directives. Stage code and the pinned runtime under `/opt/vidium`, then use one maintenance window for the persistent-state move.

This workflow supports databases that already use the normalized `tags` and `channel_tags`
tables. Databases whose channel tags exist only in the legacy `channels.tags` column are outside
the supported upgrade path; this repository does not provide a legacy tag migration.

Before stopping anything:

- Confirm `/root/vidium` and `/opt` have the same filesystem device. If they differ, an atomic metadata-only move is impossible; stop and arrange enough backup space first.
- Save copies of `.env`, `data/`, the configured cookies file, the active nginx site, and all vidium systemd units off the VPS.
- Record database row counts, job status counts, and media file counts.
- Prepare the `vidium` account, root-owned code/runtime, updated units, and an nginx candidate that retains all certbot TLS directives and changes only application paths/rate-limit locations.

During the maintenance window:

1. Stop `vidium-proxy-check.timer`, `vidium-server`, and `vidium-worker`. The worker may take up to 30 minutes to finish its active jobs.
2. Run `PRAGMA wal_checkpoint(TRUNCATE)` and `PRAGMA quick_check` against the stopped database.
3. Atomically move `data/` and `media/` from `/root/vidium` to `/opt/vidium`; copy `.env` and update absolute paths to `/opt/vidium`.
4. Apply the ownership and modes documented below, install the prepared units/nginx file, run `systemctl daemon-reload` and `nginx -t`.
5. Start the server first and verify the login/feed and database counts. Then start the worker and proxy timer and verify job statuses and media access.

Keep the old root-owned code, old `.env`, unit files, and nginx file until post-deploy checks pass. Rollback consists of stopping the new units, moving `data/` and `media/` back on the same filesystem, restoring the saved units/nginx file, and starting the old services. The aggregate play-count table is ignored by old code; play events accumulated only after the upgrade are intentionally not part of the rollback guarantee.

Production permissions:

- `/opt/vidium`, source, runtime, and deploy files: `root:vidium`, directories `0750`, files `0640` (executables retain execute permission).
- `.env` and any configured cookies file: `vidium:vidium`, `0600`.
- `data/`: `vidium:vidium`, directories `0700`, files `0600`.
- `media/`: `vidium:vidium`, directories `2750`, files `0640`; nginx's `www-data` account belongs to the `vidium` group.

## Deploy From A Local Checkout

The local checkout is the source of truth. Ordinary deployment uses `scripts/deploy.sh`, which refuses a dirty checkout, requires `HEAD` to match `origin/master`, verifies the successful GitHub Actions `quality` check for that commit, builds browser assets locally, and sends only runtime-relevant files.

Local deployment prerequisites are Git, the pinned development Node.js, rsync, and SSH. Git is required only on the local machine; it is not installed on the VPS.

### First deploy

On a fresh VPS, create the application directory and copy the runtime source plus the bootstrap script:

```bash
ssh root@<VPS_IP> 'mkdir -p /opt/vidium'
rsync -av \
  --include='/setup.sh' \
  --include='/src/***' \
  --include='/scripts/' \
  --include='/scripts/setup/***' \
  --include='/scripts/check-proxy-status.ts' \
  --include='/scripts/runtime-inventory.sh' \
  --include='/package.json' \
  --exclude='*' \
  ~/<project_path>/vidium/ \
  root@<VPS_IP>:/opt/vidium/
```

Run setup once on the VPS:

```bash
ssh root@<VPS_IP>
cd /opt/vidium
bash setup.sh your-domain.com
nano .env
exit
```

`setup.sh` prepares the machine by running both helper scripts: it installs system/runtime dependencies, then creates `data/`, `media/`, `deploy/`, nginx config, systemd units, and `.env` when that file is absent. An existing `.env` is preserved. The first copy must contain `setup.sh`, `scripts/setup/install-dependencies.sh`, and `scripts/setup/apply-host-config.sh`. Do not use the wrapper or host configurator as a normal code deploy command.

After setup, leave the SSH session and deploy the complete verified revision from the local checkout:

```bash
scripts/deploy.sh root@<VPS_IP>
ssh root@<VPS_IP> 'systemctl enable --now vidium-server vidium-worker vidium-proxy-check.timer'
```

For HTTPS, point DNS to the VPS and run `certbot --nginx -d your-domain.com` on the VPS.

### Subsequent deploy

Run from the local project root:

```bash
scripts/deploy.sh root@<VPS_IP>
```

The script builds static assets before changing the VPS, rsyncs server code and the prepared assets, restarts `vidium-server` and `vidium-worker`, verifies both units and the local HTTP endpoint, then writes the deployed commit to `/opt/vidium/.deployed-revision`. The source rsync deletes stale files only inside the allowlisted deploy set; excluded persistent files and directories such as `.env`, `data/`, and `media/` are not deleted.

## Shared live stream

Stage 11 is for isolated staging. Keep public traffic off the stand until
stage 12. The socket controls playback; disabling it does **not** hide the
page or stop catalog checks for enabled channels. Leave all channels off
on other hosts. Never run the manual worker alongside the service.

### Fresh host

Follow [first deploy](#first-deploy). Setup installs the live units, HTTP
server drop-in and internal nginx snippet. Only enable the **socket**
on the stand. For a real source the existing `YTDLP_PROXY` must point to
a local SOCKS5 listener (`socks5h://127.0.0.1:PORT`). Check the
[pinned binaries and TLS](live/02-source.md#как-повторить). Keep `.env`
and the cookie seed `vidium:vidium 0600`. The live jar `live.txt` and its
fingerprints live beside the queue jars in `data/ytdlp-cookies/` (`0700`,
files `0600`). Preserve all jars, fingerprints and both DB lock files.
Stop the socket and service **as well as** the queue worker before resetting
jars or changing runtime binaries. Rotate the seed atomically and leave it
available for both workers. Never send cookies, proxy URLs or session IDs
to logs.

### Existing HTTPS host

1. Reserve a maintenance window. Confirm `www-data` belongs to `vidium`,
   the pinned dependencies are installed and the existing proxy is suitable.
   Block incoming traffic. Save the active site and symlink, snippets, units
   and drop-ins, enablement state, `.deployed-revision`, root-owned source,
   scripts, package manifest and matching `deploy/` outside the rsync tree.
   If installed, stop `vidium-live.socket vidium-live.service` together.
   Stop the proxy timer/check, server and worker; allow 30 min for downloads.
   Back up `.env`, seed, jars, media and stopped SQLite data including WAL
   securely. Check `PRAGMA quick_check` is `ok`.
2. Run `scripts/deploy.sh root@HOST` locally from the clean checked
   `origin/master`. On the host, as root:

   ```bash
   cd /opt/vidium
   bash scripts/setup/install-live.sh
   ```

   This installs only the live units, `vidium-server.service.d/live.conf`
   and `/etc/nginx/snippets/vidium-live.conf`. It reloads systemd and checks
   the units. It leaves the site, Certbot files, `.env`, DB and media in place.
   Skip this step on ordinary updates. For a later unit/snippet change,
   stop both live units again before running the helper.
3. Insert this line **once** inside the serving `server {}` block alongside
   `/protected_media/`. Leave Certbot's redirect block and TLS directives
   intact. Review the diff. Never use `--force-nginx` for migration.

   ```nginx
   include /etc/nginx/snippets/vidium-live.conf;
   ```

   Run `nginx -t && systemctl reload nginx`. On error restore the saved site
   and snippet before retrying. Restart `vidium-server` for its drop-in,
   start `vidium-proxy-check.timer`, then on the isolated stand:

   ```bash
   systemctl enable --now vidium-live.socket
   ```

### Updates and diagnostics

Full deploy stops the installed socket and service before source rsync.
After worker recovery, server restart and HTTP smoke, it starts and checks
the socket only if enabled, then records the revision. An interrupted sync
can leave activation stopped: keep traffic paused and repeat the full
checked deploy or roll back. Viewers must select again. Static-only deploys
leave the live process and listener alone; use only for browser changes.

```bash
systemd-analyze verify vidium-server.service vidium-live.socket vidium-live.service
nginx -t
systemctl is-active vidium-server vidium-worker vidium-live.socket
systemctl show vidium-live.service -p MainPID -p ActiveState -p Result
stat -c '%U:%G %a %n' /run/vidium-live /run/vidium-live/control
journalctl -u vidium-live.service -u vidium-live.socket -n 30 --no-pager
curl -sS -o /dev/null -w '%{http_code}\n' https://HOST/protected_live/1
curl -sS -o /dev/null -w '%{http_code}\n' 'https://HOST/live/stream?generation=1'
```

Expect 404 and 401. After reboot or deploy, expect three active units and
`MainPID=0` until a valid switch. Never probe the control socket by connecting.
Check [socket permissions](server-runtime.md#installed-live-transport-stage-11).
On the stand enable one channel in `/admin`, select it in `/live`, check
`video/mp4`, `no-store`, no proxy temp writes and `control.data` mode `0660`.
After Stop allow 60 seconds plus cleanup. For 503 check the socket and
server drop-in; for 502 check the lease, data socket and nginx group access.
Check the feed and ordinary media with live stopped.

### Rollback to the preceding host configuration

Block traffic, run `systemctl stop vidium-live.socket vidium-live.service`
and `systemctl disable vidium-live.socket`. Check the service cgroup is
empty, including detached FFmpeg and yt-dlp. Stop server, worker, proxy
timer and check. Restore the saved site, snippets, units and drop-ins;
remove only newly introduced `vidium-live.{socket,service}`,
`vidium-server.service.d/live.conf` and `snippets/vidium-live.conf` if
absent before. Run `systemctl daemon-reload` and `nginx -t && systemctl reload nginx`.
Restore the saved source, scripts, manifest, hashed assets and revision as
one set. Keep the expanded DB and jars ([stage 03](live/03-settings.md#результат)).
Verify `PRAGMA quick_check`, start worker, server and timer, check HTTPS,
login, feed and media. Restore previous enablement. An exact DB restore
requires the stopped snapshot without newer WAL/SHM and loses later writes.

## Queue priority upgrade (stage 8.1)

Fresh installs create the current `jobs` table. On an existing host, schedule a
maintenance window, stop incoming requests and stop both application units. Check
free space for a table rebuild, indexes and WAL. With all writers stopped, checkpoint
the WAL (`PRAGMA wal_checkpoint(TRUNCATE)`), verify `PRAGMA quick_check` returns `ok`
and save a consistent SQLite backup and the deployed revision. Record job counts
by status. No environment or unit changes are required.

Use the normal checked full deploy. The first application connection rebuilds the
legacy table and creates indexes in one `BEGIN IMMEDIATE` transaction. Both units
check the schema under the same lock. Old rows retain their IDs, payloads, attempts,
errors and timestamps, with `priority = 0` and `result = NULL`. Verify both services,
`PRAGMA quick_check`, the new columns and a manual download before reopening traffic.
Account for normal worker recovery and processing when comparing job counts.

For a code rollback, stop traffic and both units and verify
`SELECT count(*) FROM jobs WHERE type='fetch_metadata'` returns zero before running
the previous worker. Stage 8.1 never creates those jobs. The previous code accepts
the additional columns and ignores priority; keep the upgraded table for a code-only
rollback. For an exact schema rollback restore the matching stopped database backup
and previous revision together, without reusing newer WAL/SHM files. Restoring the
backup loses changes since the snapshot.

## Administrative queue protection (stage 8.2)

Use the normal full deploy with both services stopped before switching revisions
so that an old server cannot delete active jobs during worker recovery. No new
schema, environment settings or units are required. Check that processing jobs
have disabled delete buttons in `/admin`. For rollback deploy the previous checked
code and matching assets together with both services stopped. Corrected stale
statuses persist; rolling back code does not restore deleted files or jobs.

## Retiring sequential claims

The stage 9 rollback window has closed. On the first start of either service,
SQLite drops `idx_jobs_sequential` under the queue schema lock. No job rows
or saved limits change. After restart, check `PRAGMA index_list(jobs)` against
the [five working indexes](server-runtime.md#queue-scheduling).
For rollback stop traffic and both services, wait for child processes to exit,
then restore the preceding stage 9 code and matching assets. Its bootstrap
recreates the index; allow space and startup time for that build. Start one
worker and the server. Keep the current database, cookie jars and lock file.

## Live download limits (stage 9)

Use the full release with matching static assets and one worker. The idempotent
stage 9 bootstrap added only `worker_limits` (one optional STRICT row). No unit, nginx or `.env`
changes are needed. Start at **1/1/2** on the small host. In `/admin` check
**Concurrent downloads** and refresh the status to see processing job counts.
See [queue scheduling](server-runtime.md#queue-scheduling) for ranges, the
two-second update cycle, proxy cooldown and the API.

**Quick return:** use **Restore 1/1/2** and allow excess work to finish.
Zero pauses new claims but does not cancel work or stop incoming requests.
Changing capacity never deletes cookie copies. Preserve `catalog`, `media-1`,
`media-2`, `media-3` jars and all `.sha256` files. Rotation follows the
[seed procedure](#isolated-yt-dlp-cookies-stage-84); a dormant slot can donate
a verified current-generation jar. Never edit a live jar.

**Historical rollback to stage 8:** stop incoming requests, stop the worker gracefully and
stop the server. Verify that no child processes remain, including detached
yt-dlp and FFmpeg groups. Keep `KillMode=mixed`, `TimeoutStopSec=30min` and the
`.worker-lock` file. Back up a consistent SQLite snapshot, the seed and the
entire private cookie directory with checksums and permissions. Restore matching
stage 8 code and static assets. Start one worker, then the server, and check queue
and UI. The stage 8 → 9 → 8 → 9 rehearsal confirmed that stage 8 ignores saved
pauses and can process a pending retry. Stage 9 sees both the completion and
the original pause on return. Retain
the new table and extra jars for a later upgrade. Restoring an older DB loses
subsequent writes; do so only after explicitly accounting for that data loss.

## Three queue consumers (stage 8.5)

Upgrade from 8.4 with the full deploy. Keep exactly one `vidium-worker`: its
startup recovery is global. No schema, unit or environment changes are required.
The service account must be able to create `<DB_PATH>.worker-lock` beside the
database on local storage. Keep this file in place across restarts. If startup
reports `another worker is already running`, stop the competing process and wait
for its shutdown before restarting the unit. Do not delete the file to unlock
the worker. The 8.4 worker does not participate in locking, so do not overlap
old and new versions during upgrade or rollback.
Keep the private cookie directory and its fingerprints. Save the current revision
and a consistent database backup before upgrading.

Check the journal for `worker started`. During a long download, submit a new
manual video URL and verify metadata registration and thumbnail creation can
finish independently. Inspect the admin queue: at most one catalog job, one
media job and one thumbnail job should be processing. Monitor memory and proxy
errors with two simultaneous yt-dlp processes.

To roll back, stop the worker and wait for the unit to exit before restoring
the 8.4 revision and matching assets. Restart the worker, then the server.
The sequential consumer understands every job and uses the same cookie files.
Keep the database and pending jobs; startup recovers interrupted attempts.

## Isolated yt-dlp cookies (stage 8.4)

Use the normal full deploy. No database migration, new environment variables
or systemd units are required. Before upgrading, stop `vidium-worker`, back up
the configured cookie file securely and check that it is a nonempty regular
Netscape file readable by `vidium` (`0600`, not a symlink, at most 8 MiB). If cookies are
disabled, leave `YTDLP_COOKIES` empty. Move any required options out of local
yt-dlp config files: the worker now ignores them.

Keep the seed outside the reserved `ytdlp-cookies/` directory next to `DB_PATH`,
normally `/opt/vidium/data/ytdlp-cookies/`. The worker needs write access to
the database directory. After one catalog operation and one media download,
check that `catalog.txt` and `media-1.txt` are separate files (`0600`, directory
`0700`). Treat the directory and its backups as secrets. Do not print file
contents or publish them with static assets.

- Rotate by atomically replacing the seed at the same path with a fresh export.
  Each executor picks up changed contents on its next call. Active processes
  finish with their own copies. Restart the worker if the configured path changes.
  A missing or malformed seed leaves existing sessions active. Recovery prefers
  a verified copy from the other executor when idle, then the seed. Keep the
  `.sha256` files with their jars across restarts. Removing the seed alone
  does not disable authenticated requests.
- To reset both copies, stop the worker, remove the reserved directory and
  restart. For permanent removal, also clear `YTDLP_COOKIES` and remove the
  seed before restarting. Disabling the setting alone leaves dormant copies.
- To roll back, stop the worker, remove the reserved directory and restore the
  8.3 code and matching assets. Ensure the original seed is writable by `vidium`
  again: 8.3 passes that file directly to yt-dlp. Restart the services normally.
  No queue conversion is needed. Per-executor changes are not merged into the seed.

## Asynchronous manual additions (stage 8.3)

Use a full checked deploy, including matching browser assets. Before upgrading,
pause incoming requests, stop `vidium-server` and `vidium-worker`, verify both are
stopped, and save the deployed revision, a consistent SQLite backup (including any
WAL contents) and the configured cookies file. The worker uses the existing
`YTDLP_COOKIES` path. No new settings or units are needed. The deploy script
restarts the worker first and waits up to 30 seconds for `worker started` from
that systemd invocation in the journal before restarting the server. If this
fails, keep traffic paused and inspect the worker unit and its journal.

Check both services and open a freshly loaded admin feed. Submit a new video URL,
check the 202 response and successful status polling, then refresh the feed and
verify the card. Repeating the URL should report `exists`. Resume traffic.

For rollback stop new submissions and drain metadata jobs with the current worker.
Stop both services and verify `SELECT count(*) FROM jobs WHERE type='fetch_metadata'
AND status IN ('pending','processing')` is zero before starting 8.2. That worker
excludes metadata; completed history can stay.
Restore matching code and assets together. For an exact rollback or if jobs cannot
drain, restore the stopped database and cookies backup from before the upgrade,
without newer WAL/SHM files. This loses subsequent changes.

## One-time Shorts timestamp upgrade

Fresh and migrated databases use `videos.short_marked_at`. For a database that
predates this column, use the one-time script and instructions from commit
`1e76ff2` with both services stopped **before** deploying. Rolling back to the
previous schema requires restoring the matching database backup.

## Cinema Storage And Manual Transfer

Fresh setup creates `media/cinema/`. For an existing VPS, after backing up SQLite
and deploying the checked release, create only this directory (do **not** rerun
setup or replace a Certbot-managed nginx site). Substitute the actual `MEDIA_DIR`
from your deployment if it differs:

```bash
sudo install -d -o vidium -g vidium -m 2750 /opt/vidium/media/cinema
```

This step is idempotent. First verify that the media root and its parents are
trusted real directories, not symlinks. nginx's `www-data` must already belong to
`vidium`; the app/root directories must allow group traversal but not group writes
by nginx. Final files use `vidium:vidium`, mode `0640`. The SQLite bootstrap adds
only an independent table and index; it does not rewrite existing videos.
Ordinary deploy excludes all of `media/`, including Cinema and `.part` files.
Cleanup scans only `videos/` and `audio/`, never Cinema.

Create an entry in `/cinema` as admin. Substitute its generated `UID`, your SSH
target and local browser-ready MP4. From the local machine:

```bash
rsync -avP './film.mp4' root@VPS:/opt/vidium/media/cinema/UID.mp4.part
```

Only after rsync succeeds, on the VPS:

```bash
chown vidium:vidium /opt/vidium/media/cinema/UID.mp4.part
chmod 0640 /opt/vidium/media/cinema/UID.mp4.part
mv -n /opt/vidium/media/cinema/UID.mp4.part /opt/vidium/media/cinema/UID.mp4
test ! -e /opt/vidium/media/cinema/UID.mp4.part
```

`mv -n` must not overwrite an existing final file. Verify that `.part` disappeared:
its exit status alone is insufficient. A same-directory rename is atomic, does
not transcode, and does not create a second full copy. Refresh the catalog after
rename. A `.part` is never playable; repeat rsync after an interrupted transfer.

Root SSH is only an example of the existing workflow, not a requirement. For a
regular SSH operator, an administrator must arrange narrowly authorized sudo or
directory write permissions without giving `www-data` write access. For example,
transfer to the operator's private staging directory, then use authorized sudo to
rsync into the expected `.mp4.part`, chown/chmod and rename there. Staging may need
extra disk space; do not grant a shell to the `vidium` service account. Do not store
SSH hosts, keys or passwords in the app.

Films and unfinished transfers are not auto-cleaned and may fill the disk. Monitor
the existing disk indicator; delete a record through its Cinema UI or remove stale
`.part` files manually. **Stop rsync/mv before deleting its entry**: an external
transfer can otherwise recreate orphan files after deletion. Orphans are not
served and are not automatically swept. A real deletion error preserves the row
for retry; already-open nginx playback is not guaranteed to stop immediately.

After an authorized production deploy, perform this Cinema smoke test:

1. Back up the database and verify the Cinema directory owner and modes.
2. Check login, the existing feed, and server/worker health.
3. Create a test entry as admin; a regular user sees it waiting for a file,
   while a guest cannot access the catalog.
4. Transfer a small browser-compatible MP4 as `.part`; it must remain unavailable.
5. Apply the documented permissions and rename; refresh the catalog and check real
   playback, seeking, Range requests and response headers through nginx.
6. Verify that `/protected_media/cinema/...` cannot be accessed directly, guests
   receive no media bytes, authenticated playback works, and private media responses
   use the intended cache policy.
7. Stop any transfer, delete through the UI, and verify that the entry and both
   filenames are gone. A repeated deletion must be safe.

Mocked browser media and Node tests of `X-Accel-Redirect` do not replace these checks.
No nginx reload is needed unless its configuration actually changes.

## Static-only Deploy

Browser assets (`/engine/`, `/parts/`, `/static/`) are content-hashed at deploy time so nginx can serve them with long-lived immutable caching. The Node server reads `deploy/asset-manifest.json` and emits hashed URLs in HTML.

When only browser files changed, use the static-only wrapper:

```bash
scripts/deploy-static.sh root@<VPS_IP>
```

It runs the same clean-checkout, `origin/master`, required-CI, restart, smoke-check, and revision-recording steps as the full deploy, but skips the server-source rsync. Do not use it when server code or runtime scripts changed.

Optional env override: `ASSET_MANIFEST_PATH` in `.env` (default: `<app>/deploy/asset-manifest.json`).

### Migrating an existing VPS to hashed assets

1. Prepare and stage assets without restarting Node:

   ```bash
   node scripts/prepare-static.ts
   rsync -av --delete --chown=root:vidium --chmod=D750,F640 \
     tmp/vidium-static/ root@<VPS_IP>:/opt/vidium/deploy/
   ```

2. Edit the nginx site config: point `/static/`, `/engine/`, and `/parts/` aliases to `${APP_DIR}/deploy/` and set `Cache-Control: public, max-age=31536000, immutable`. See `scripts/setup/apply-host-config.sh` for the current template.
3. Run `nginx -t && systemctl reload nginx`.
4. Run `scripts/deploy.sh root@<VPS_IP>` from the clean local checkout to deploy and verify the complete revision.

Remove any old `static` → `src/static` symlink; it is no longer used.

## Static Assets And nginx

Browser modules under `/engine/`, `/parts/`, and `/static/` are served by nginx aliases. Restarting Node does not fix 404s for those files.

If nginx config changed:

```bash
ssh root@<VPS_IP> 'nginx -t && systemctl reload nginx'
```

For every server-code change, use the complete deployment command:

```bash
scripts/deploy.sh root@<VPS_IP>
```

For a browser-only change, use `scripts/deploy-static.sh` as described above. Restarting Node alone does not update hashed files under `deploy/`.

## Checks After Deploy

```bash
ssh root@<VPS_IP> 'systemctl status vidium-server vidium-worker --no-pager'
ssh root@<VPS_IP> 'journalctl -u vidium-server -n 50 --no-pager'
ssh root@<VPS_IP> 'journalctl -u vidium-worker -n 50 --no-pager'
ssh root@<VPS_IP> 'cd /opt/vidium && bash scripts/runtime-inventory.sh' \
  > "vidium-runtime-inventory-$(date -u +%Y%m%dT%H%M%SZ).tsv"
```

`scripts/deploy.sh` already verifies the systemd units and local HTTP endpoint. The commands above provide additional diagnostics and a runtime inventory. The inventory command is read-only, performs no network requests, and does not read `.env`, cookies, or host identity. Run it through `bash` because rsync deploys apply file mode `F640` and do not preserve an executable bit. Keep the resulting TSV as input to a separate CVE check; the inventory script does not assess vulnerabilities or install a scanner. It exits nonzero when a required production component is absent or the platform is unsupported.
