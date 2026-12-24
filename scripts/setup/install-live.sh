#!/bin/bash
set -euo pipefail

# Run as root on a configured host, with live activation stopped.
APP_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
UNITS=/etc/systemd/system
if [[ ! "$APP_DIR" =~ ^/[A-Za-z0-9._/-]+$ ]] || [ ! -x "$APP_DIR/runtime/node/bin/node" ]; then
  echo "ERROR: expected a configured vidium installation." >&2
  exit 1
fi
if systemctl is-active --quiet vidium-live.socket vidium-live.service; then
  echo "ERROR: stop vidium-live.socket and vidium-live.service first." >&2
  exit 1
fi

install -m 0644 "$APP_DIR/scripts/setup/vidium-live.conf" /etc/nginx/snippets/vidium-live.conf
install -d -m 0755 "$UNITS/vidium-server.service.d"
cat > "$UNITS/vidium-server.service.d/live.conf" <<'EOF'
[Service]
Environment=LIVE_SOCKET=/run/vidium-live/control
EOF

cat > "$UNITS/vidium-live.socket" <<'EOF'
[Unit]
Description=vidium - live selection

[Socket]
ExecStartPre=/usr/bin/install -d -o vidium -g vidium -m 0750 /run/vidium-live
ListenStream=/run/vidium-live/control
SocketUser=vidium
SocketGroup=vidium
SocketMode=0600
Accept=no
RemoveOnStop=yes

[Install]
WantedBy=sockets.target
EOF

cat > "$UNITS/vidium-live.service" <<EOF
[Unit]
Description=vidium - shared live stream
Requires=vidium-live.socket
After=vidium-live.socket network.target

[Service]
User=vidium
Group=vidium
WorkingDirectory=${APP_DIR}
Environment=LIVE_SOCKET=/run/vidium-live/control
ExecStart=${APP_DIR}/runtime/node/bin/node --env-file=${APP_DIR}/.env src/live-service.ts
UMask=0077
KillMode=mixed
TimeoutStopSec=10s
EOF

systemctl daemon-reload
systemd-analyze verify vidium-server.service vidium-live.socket vidium-live.service
