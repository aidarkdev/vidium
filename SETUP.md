# vidium — setup guide

## 1. System setup

The supported bootstrap platform is a fresh Ubuntu 24.04 x86_64 system. The setup script exits before downloads or system changes on any other architecture.

Copy the bootstrap files with the first-deploy rsync command from `docs/deploy.md`, then run the setup script on the VPS:

```bash
cd /opt/vidium
sudo bash setup.sh your-domain.com
```

To let setup configure UFW explicitly, pass the SSH port that must remain open, for example `--configure-firewall=2222`. Without that option setup does not change UFW. Use `--force-nginx` only when intentionally replacing an existing site; it creates timestamped backups, but the generated template does not preserve Certbot directives.

The domain can alternatively be supplied through the environment: `DOMAIN=your-domain.com sudo -E bash setup.sh`.

The wrapper:

- Runs `apt update` without a full OS upgrade
- Installs pinned Node.js 24 from the official release tarball, pinned yt-dlp, and Ubuntu-packaged nginx, certbot, and curl
- Creates `data/` and `media/` directories with correct ownership
- Sets up nginx config with static file serving, media proxy and an internal live location
- Creates the unprivileged `vidium` system account and systemd units configured to run as it
- Creates `.env` only when it is absent; an existing file is preserved and its owner/mode are corrected
- Leaves the vidium services stopped until they are explicitly enabled below

## 2. Configure `.env`

```bash
nano .env
```

`scripts/setup/apply-host-config.sh` generates the runtime values below. `PORT` and `HOST`
are fixed because nginx proxies to the same private endpoint; changing either value is rejected
at application startup.

| Variable | Required | Generated value / default | Purpose and when to change |
|---|---|---|---|
| `PORT` | Yes | `3000` | Fixed internal Node port; do not change. |
| `HOST` | Yes | `127.0.0.1` | Fixed loopback bind address; do not change. |
| `DB_PATH` | Yes | `<app>/data/vidium.db` | SQLite database path. Update only when intentionally moving persistent data. |
| `MEDIA_DIR` | Yes | `<app>/media` | Video, audio, and thumbnail root. Update only when intentionally moving media. |
| `DISK_HIGH_WATERMARK` | Yes | `0.80` | Disk usage from `0` to `1` at which cleanup starts. Must exceed the low watermark. |
| `DISK_LOW_WATERMARK` | Yes | `0.60` | Cleanup target from `0` to `1`. Must be lower than the high watermark. |
| `YTDLP_PROXY` | No | Empty | Optional SOCKS/HTTP proxy used by yt-dlp. |
| `PROXY_STATUS_PATH` | With proxy | `<app>/data/proxy-status.json` | Status file written by the proxy-check timer; required when `YTDLP_PROXY` is set. |
| `YTDLP_COOKIES` | No | Empty | Optional Netscape cookies seed (regular file, `0600`, outside `ytdlp-cookies/`). The worker reads it and maintains separate writable copies beside `DB_PATH`. See [rotation and rollback](docs/deploy.md#isolated-yt-dlp-cookies-stage-84). |
| `CRAWL_INITIAL` | Yes | `15` | Positive integer limiting the first explicit channel crawl. |
| `INVITE_CODE` | Yes | Randomly generated | Secret required for registration. Keep it private. |
| `SESSION_MAX_AGE` | Yes | `604800000` | Positive integer session lifetime in milliseconds. |
| `DEFAULT_LANG` | Yes | `ru` | Default UI and YouTube metadata language; supported values are `en` and `ru`. |
| `ASSET_MANIFEST_PATH` | No | `<app>/deploy/asset-manifest.json` | Optional override for the prepared browser asset manifest. |

The domain is deployment input for nginx and Certbot, not an application runtime variable.
Pass it to `setup.sh` as shown above. Legacy `.env` entries named `DOMAIN` or `YTDLP_SLEEP`
are ignored and may be removed during normal configuration maintenance.

If you configure a cookies file, make it readable only by the service account: `sudo chown vidium:vidium /path/to/cookies.txt` and `sudo chmod 0600 /path/to/cookies.txt`.

## 3. Start services

```bash
sudo systemctl enable --now vidium-server vidium-worker vidium-proxy-check.timer
```

**Live (isolated staging only until stage 12):** setup installs the live
units and sets `LIVE_SOCKET` through systemd. Leave it out of `.env`.
Keep channels disabled on public hosts. On a private stand, configure
`YTDLP_PROXY=socks5h://127.0.0.1:PORT` with the actual local SOCKS port,
then enable `vidium-live.socket` with `sudo systemctl enable --now vidium-live.socket`.
The service starts on selection. See [existing hosts, checks and rollback](docs/deploy.md#shared-live-stream).

Check status:

```bash
sudo systemctl status vidium-server vidium-worker vidium-proxy-check.timer
```

View logs:

```bash
sudo journalctl -u vidium-server -f   # server
sudo journalctl -u vidium-worker -f   # worker (crawling, downloads)
```

## 4. Register and log in

Open `http://localhost` in your browser. You'll be redirected to `/login`.

1. Click the register link
2. Enter the invite code from `.env`
3. Pick a 3–64 character login without surrounding spaces and a 12–1024 character password

## 5. Add channels

On the feed page, click **"Add channel"**, paste a YouTube channel URL (`https://www.youtube.com/@name`), optionally add comma-separated tags, and submit. The worker crawls videos once for each new channel. Use `https://www.youtube.com/@name/streams` when first adding the channel to include streams too.

Watch progress:

```bash
sudo journalctl -u vidium-worker -f
```

After crawling finishes (1-3 minutes per channel), refresh the page — video cards with thumbnails will appear.

## 6. Using vidium

On the live stand, enable a channel and choose the next height limit
(360p or 480p) in `/admin`. Any signed-in viewer can switch `/live` for
everyone. Stop disconnects just that viewer. With no playback heartbeat
the source shuts down after 60 seconds.

- **Feed** — shows all videos sorted by date, filterable by tags
- **Add video** (admin) — submit a YouTube URL and leave the form open to see queue progress and the result. The worker fetches metadata. Closing the form stops updates but the job continues; resubmitting the same link checks for an existing video or joins an active job. Refresh the feed after success.
- **Download** — click "Download video" or "Download audio" on any card; the worker downloads in the background
- **Concurrent downloads** (admin) — `/admin` saves media/thumbnail/yt-dlp limits in SQLite (defaults 1/1/2). Zero pauses new starts for media or thumbnails. See [scheduling](docs/server-runtime.md#queue-scheduling) and [rollback](docs/deploy.md#live-download-limits-stage-9).
- **Watch/Listen** — once downloaded, buttons change to "Watch" / "Listen" for streaming through the browser
- **Auto-update** — RSS polling runs every 30 minutes to pick up new uploads

### Cinema: manually prepared local films

After login, open **Cinema** (`/cinema`). Only admins create/delete entries;
other users can watch. The only creation field is the title. Each entry shows
the admin its UID, expected path under `MEDIA_DIR/cinema/`, and transfer commands.
Films never appear in YouTube feeds, RSS, downloads, or automatic disk cleanup.

Prepare a browser-compatible MP4 yourself (recommended H.264/AAC with faststart).
The app does not inspect codecs, transcode, upload, or generate posters. Follow
the `.part` → final-file workflow in [deployment documentation](docs/deploy.md#cinema-storage-and-manual-transfer).
Refresh the catalog after the rename; no attach/import action is needed.

Cinema files and unfinished transfers can fill the disk: monitor the existing
disk indicator and remove films explicitly. Stop an entry's SSH transfer before
deleting it. Deletion removes its record, final file and `.part`; it is irreversible.
Already-open playback may continue until nginx closes the file.

## 7. HTTPS (production)

Point DNS to your server, then:

```bash
sudo certbot --nginx -d your-domain.com
```

## Troubleshooting

**Services won't start** — check logs: `sudo journalctl -u vidium-server -n 50`

**Crawling fails** — YouTube may block requests. Set `YTDLP_PROXY` in `.env`. If yt-dlp needs an update, review the upstream release, update `YTDLP_VERSION` and `YTDLP_SHA256` in `scripts/setup/dependency-versions.sh`, deploy the change, run the dependency installer, then restart `vidium-worker`.

**Node.js needs an update** — review the upstream release, update `NODE_VERSION` and `NODE_SHA256` in `scripts/setup/dependency-versions.sh`, deploy the change, run the dependency installer on the VPS, then restart `vidium-server` and `vidium-worker`.

**Downloads fail** — check disk space. vidium auto-cleans old media when disk usage exceeds `DISK_HIGH_WATERMARK`.

**Permission errors** — ensure `data/` and `media/` are owned by the service account: `sudo chown -R vidium:vidium data media`
