#!/usr/bin/env bash
set -euo pipefail

# Persist workspace, worker state, Chrome profile, Claude/Codex/gh logins on /data volume.
mkdir -p \
  /data/workspace \
  /data/worker-state \
  /data/claude \
  /data/codex \
  /data/chrome-config \
  /data/gh \
  /root/.config

link_persist() {
  local src="$1"
  local dst="$2"
  if [ -e "$dst" ] && [ ! -L "$dst" ]; then
    rm -rf "$dst"
  fi
  ln -sfn "$src" "$dst"
}

link_persist /data/workspace /root/eevee-workspace
link_persist /data/worker-state /root/.eevee-worker
link_persist /data/claude /root/.claude
link_persist /data/codex /root/.codex
link_persist /data/chrome-config /root/.config/google-chrome
link_persist /data/gh /root/.config/gh

if [ ! -f /data/claude.json ]; then
  echo '{}' > /data/claude.json
fi
link_persist /data/claude.json /root/.claude.json

DISPLAY_NUM="${EEVEE_DISPLAY:-:99}"
SCREEN_GEOM="${EEVEE_SCREEN_GEOM:-1440x900x24}"

# Start virtual X11 desktop + window manager + localhost-only noVNC (access via `fly proxy 6080:6080`).
Xvfb "${DISPLAY_NUM}" -screen 0 "${SCREEN_GEOM}" -ac +extension GLX +render -noreset >/tmp/xvfb.log 2>&1 &
XVFB_PID=$!
sleep 1
export DISPLAY="${DISPLAY_NUM}"
eval "$(dbus-launch --sh-syntax)" >/dev/null 2>&1 || true
openbox-session >/tmp/openbox.log 2>&1 &
x11vnc -display "${DISPLAY_NUM}" -localhost -nopw -forever -shared -rfbport 5900 >/tmp/x11vnc.log 2>&1 &
websockify --web=/usr/share/novnc/ 127.0.0.1:6080 127.0.0.1:5900 >/tmp/novnc.log 2>&1 &

cleanup() {
  kill "${XVFB_PID}" 2>/dev/null || true
}
trap cleanup EXIT

# Run @eevee/vps-worker in foreground. When EEVEE_IDLE_SHUTDOWN_SECONDS elapses with no active
# tasks, it exits 0 so Fly stops the Machine and compute billing drops to $0/sec.
exec node /app/services/vps-worker/dist/src/index.js
