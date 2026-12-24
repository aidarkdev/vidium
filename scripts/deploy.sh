#!/usr/bin/env bash
set -euo pipefail

VPS="${1:?usage: deploy.sh root@host [app-dir]}"
APP_DIR="${2:-/opt/vidium}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
GITHUB_REPOSITORY="${VIDIUM_GITHUB_REPOSITORY:-aidarkdev/vidium}"
STATIC_ONLY="${VIDIUM_DEPLOY_STATIC_ONLY:-false}"

case "${APP_DIR}" in
  /*) ;;
  *)
    echo "ERROR: app-dir must be an absolute path." >&2
    exit 1
    ;;
esac
if [[ ! "${APP_DIR}" =~ ^/[A-Za-z0-9._/-]+$ ]]; then
  echo "ERROR: app-dir contains unsupported characters." >&2
  exit 1
fi

if [ -n "$(git -C "${ROOT}" status --porcelain --untracked-files=normal)" ]; then
  echo "ERROR: deployment requires a clean checkout, including no untracked files." >&2
  exit 1
fi

REVISION="$(git -C "${ROOT}" rev-parse HEAD)"
git -C "${ROOT}" fetch --quiet origin master
REMOTE_REVISION="$(git -C "${ROOT}" rev-parse origin/master)"
if [ "${REVISION}" != "${REMOTE_REVISION}" ]; then
  echo "ERROR: HEAD ${REVISION} is not the current origin/master ${REMOTE_REVISION}." >&2
  exit 1
fi

echo "=== Verifying required CI check for ${REVISION} ==="
VIDIUM_DEPLOY_SHA="${REVISION}" VIDIUM_GITHUB_REPOSITORY="${GITHUB_REPOSITORY}" node --input-type=module -e '
  const repository = process.env.VIDIUM_GITHUB_REPOSITORY;
  const sha = process.env.VIDIUM_DEPLOY_SHA;
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "vidium-deploy",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const response = await fetch(`https://api.github.com/repos/${repository}/commits/${sha}/check-runs`, {
    headers,
  });
  if (!response.ok) {
    console.error(`ERROR: GitHub check lookup failed: HTTP ${response.status}.`);
    process.exit(1);
  }
  const result = await response.json();
  const quality = result.check_runs?.find(
    (check) => check.name === "quality" && check.app?.slug === "github-actions",
  );
  if (quality?.status !== "completed" || quality?.conclusion !== "success") {
    console.error("ERROR: required GitHub Actions check quality is not successful for this commit.");
    process.exit(1);
  }
'

echo "=== Preparing static assets ==="
node "${ROOT}/scripts/prepare-static.ts"

if [ "${STATIC_ONLY}" != "true" ]; then
  echo "=== Quiescing live streaming before source sync ==="
  ssh "${VPS}" bash -s <<'LIVE'
set -euo pipefail
if [ -f /etc/systemd/system/vidium-live.socket ]; then
  systemctl stop vidium-live.socket vidium-live.service
fi
LIVE
  echo "=== Syncing server code ==="
  rsync -av --delete --chown=root:vidium --chmod=D750,F640 \
    --include='/src/***' \
    --include='/setup.sh' \
    --include='/scripts/' \
    --include='/scripts/setup/***' \
    --include='/scripts/check-proxy-status.ts' \
    --include='/scripts/runtime-inventory.sh' \
    --include='/package.json' \
    --exclude='*' \
    "${ROOT}/" \
    "${VPS}:${APP_DIR}/"
fi

echo "=== Syncing static assets ==="
rsync -av --delete --chown=root:vidium --chmod=D750,F640 \
  "${ROOT}/tmp/vidium-static/" "${VPS}:${APP_DIR}/deploy/"

echo "=== Restarting and checking services ==="
ssh "${VPS}" bash -s -- "${APP_DIR}" "${REVISION}" "${STATIC_ONLY}" <<'REMOTE'
set -euo pipefail

APP_DIR="$1"
REVISION="$2"

systemctl restart vidium-worker
# Type=simple reports active before SQLite recovery. Check this exact invocation.
invocation="$(systemctl show -p InvocationID --value vidium-worker)"
worker_ready=false
for _ in {1..30}; do
  if [ -n "${invocation}" ] && journalctl --quiet --no-pager -o cat \
    "_SYSTEMD_INVOCATION_ID=${invocation}" --grep='^worker started$' | grep -Fx 'worker started' >/dev/null; then
    worker_ready=true
    break
  fi
  sleep 1
done
if [ "${worker_ready}" != true ] || [ "$(systemctl show -p InvocationID --value vidium-worker)" != "${invocation}" ]; then
  echo "ERROR: worker did not finish startup; server restart skipped." >&2
  exit 1
fi
systemctl is-active --quiet vidium-worker
systemctl restart vidium-server

check_services() {
  # A single is-active call with multiple units succeeds if ANY unit is active.
  systemctl is-active --quiet vidium-server
  systemctl is-active --quiet vidium-worker
}
check_services

healthy=false
for _ in {1..10}; do
  if curl_error="$(curl --fail --silent --show-error --max-time 5 http://127.0.0.1:3000/ 2>&1 >/dev/null)"; then
    healthy=true
    break
  fi
  sleep 1
done
if [ "${healthy}" != "true" ]; then
  echo "ERROR: vidium HTTP smoke check failed after restart." >&2
  printf '%s\n' "${curl_error}" >&2
  exit 1
fi

check_services
if [ "${3:-false}" != true ]; then
  rc=0
  state="$(systemctl is-enabled vidium-live.socket)" || rc=$?
  case "${rc}:${state}" in
    0:enabled|0:enabled-runtime)
      systemctl start vidium-live.socket
      systemctl is-active --quiet vidium-live.socket
      ;;
    1:disabled|4:not-found) ;;
    *)
      echo "ERROR: cannot determine vidium-live.socket enablement (${state}, exit ${rc})." >&2
      exit 1
      ;;
  esac
fi
printf '%s\n' "${REVISION}" > "${APP_DIR}/.deployed-revision"
chown root:vidium "${APP_DIR}/.deployed-revision"
chmod 0640 "${APP_DIR}/.deployed-revision"
REMOTE

echo "Deployed ${REVISION}."
