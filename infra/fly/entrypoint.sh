#!/usr/bin/env bash
set -euo pipefail

# Phase 1 (root): ensure mounted /data volume is owned by non-root `eevee`, then drop privileges.
if [ "$(id -u)" -eq 0 ]; then
  mkdir -p \
    /data/workspace /data/worker-state /data/task-sessions /data/chrome-config /data/gh \
    /data/local/bin /data/local/npm /data/local/uv/tools /data/local/uv/cache \
    /data/local/xdg-data /data/local/xdg-cache
  # Remove any stale separate Claude login dirs so auth strictly comes from Eevee Settings.
  rm -rf /data/claude /data/claude.json /root/.claude /root/.claude.json /home/eevee/.claude /home/eevee/.claude.json
  # Disk hygiene: prune orphaned temp dirs and expired paused task sessions (>7 days).
  find /tmp -maxdepth 1 -name 'eevee-task-*' -mmin +60 -exec rm -rf {} + 2>/dev/null || true
  find /data/task-sessions -mindepth 1 -maxdepth 1 -mtime +7 -exec rm -rf {} + 2>/dev/null || true
  # Only run recursive `chown -R` on first boot (or ownership mismatch) so warm-volume cold wakes stay fast.
  EEVEE_UID="$(id -u eevee)"
  if [ "$(stat -c %u /data 2>/dev/null || echo 0)" != "$EEVEE_UID" ]; then
    chown -R eevee:eevee /data
  else
    chown eevee:eevee \
      /data /data/workspace /data/worker-state /data/task-sessions /data/chrome-config /data/gh \
      /data/local /data/local/bin /data/local/npm /data/local/uv /data/local/uv/tools /data/local/uv/cache \
      /data/local/xdg-data /data/local/xdg-cache
  fi
  if [ "$(stat -c %u /home/eevee 2>/dev/null || echo 0)" != "$EEVEE_UID" ]; then
    chown -R eevee:eevee /home/eevee
  fi
  # Leftovers of a crashed X server or Chrome profile lock would block clean startup below.
  X_NUM="${EEVEE_DISPLAY:-:99}"
  rm -f "/tmp/.X11-unix/X${X_NUM#:}" "/tmp/.X11-unix/X${X_NUM#:}-lock" "/tmp/.X${X_NUM#:}-lock"
  rm -f /data/chrome-config/SingletonLock /data/chrome-config/SingletonSocket /data/chrome-config/SingletonCookie

  # Browser access to the screen over `fly proxy`, started by hand when needed.
  cat <<'VNC' >/usr/local/bin/eevee-start-vnc
#!/usr/bin/env bash
set -euo pipefail
pkill -f "websockify.*6080" 2>/dev/null || true
websockify --web=/usr/share/novnc/ 127.0.0.1:6080 127.0.0.1:5900 >/tmp/novnc.log 2>&1 &
echo "noVNC listening on 127.0.0.1:6080 (connect via: fly proxy 6080:6080 -a eevee-worker)"
VNC
  chmod 0755 /usr/local/bin/eevee-start-vnc

  DEFAULT_WORKER_NAME="Eevee's Machine"
  exec runuser -u eevee -- env \
    HOME=/home/eevee \
    USER=eevee \
    PATH="/data/local/bin:/data/local/npm/bin:/home/eevee/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    NPM_CONFIG_PREFIX="/data/local/npm" \
    UV_TOOL_DIR="/data/local/uv/tools" \
    UV_TOOL_BIN_DIR="/data/local/bin" \
    UV_CACHE_DIR="/data/local/uv/cache" \
    PIP_USER="1" \
    PYTHONUSERBASE="/data/local" \
    XDG_DATA_HOME="/data/local/xdg-data" \
    XDG_CACHE_HOME="/data/local/xdg-cache" \
    NODE_OPTIONS="--max-old-space-size=3072" \
    EEVEE_SERVER_URL="${EEVEE_SERVER_URL:-https://eevee.work}" \
    EEVEE_TOKEN="${EEVEE_TOKEN:-}" \
    EEVEE_WORKER_NAME="${EEVEE_WORKER_NAME:-$DEFAULT_WORKER_NAME}" \
    EEVEE_WORKSPACE="${EEVEE_WORKSPACE:-/data/workspace}" \
    EEVEE_WORKER_STATE_DIR="${EEVEE_WORKER_STATE_DIR:-/data/worker-state}" \
    EEVEE_SESSIONS_DIR="${EEVEE_SESSIONS_DIR:-/data/task-sessions}" \
    EEVEE_DISPLAY="${EEVEE_DISPLAY:-:99}" \
    EEVEE_SCREEN_GEOM="${EEVEE_SCREEN_GEOM:-1440x900x24}" \
    EEVEE_WORKER_CONCURRENCY="${EEVEE_WORKER_CONCURRENCY:-2}" \
    EEVEE_IDLE_SHUTDOWN_SECONDS="${EEVEE_IDLE_SHUTDOWN_SECONDS:-180}" \
    EEVEE_MAX_UPTIME_SECONDS="${EEVEE_MAX_UPTIME_SECONDS:-3600}" \
    /usr/local/bin/eevee-fly-entrypoint
fi

# Phase 2 (non-root `eevee`): link persistent workspace/browser state and start the X server + worker.
mkdir -p /home/eevee/.config
link_persist() {
  local src="$1"
  local dst="$2"
  if [ -e "$dst" ] && [ ! -L "$dst" ]; then
    rm -rf "$dst"
  fi
  ln -sfn "$src" "$dst"
}

link_persist /data/workspace /home/eevee/eevee-workspace
link_persist /data/worker-state /home/eevee/.eevee-worker
link_persist /data/chrome-config /home/eevee/.config/google-chrome
link_persist /data/gh /home/eevee/.config/gh
link_persist /data/local /home/eevee/.local

DISPLAY_NUM="${EEVEE_DISPLAY:-:99}"
SCREEN_GEOM="${EEVEE_SCREEN_GEOM:-1440x900x24}"
SCREEN_WH="${SCREEN_GEOM%x*}"
SCREEN_W="${SCREEN_WH%x*}"
SCREEN_H="${SCREEN_WH#*x}"

# The X server is its own VNC server, so the live screen sends only what changed instead of rescanning it.
# ZlibLevel=1 keeps encoding fast and low-latency on shared CPUs.
Xtigervnc "${DISPLAY_NUM}" -geometry "${SCREEN_WH}" -depth "${SCREEN_GEOM##*x}" -rfbport 5900 -localhost \
  -SecurityTypes None -AlwaysShared -AcceptSetDesktopSize=0 -FrameRate 30 -ZlibLevel 1 -ac -noreset +extension GLX >/tmp/xvnc.log 2>&1 &
X_PID=$!
# Go on as soon as the X server listens (usually well under a second), for at most 5s.
for _ in $(seq 100); do
  [ -S "/tmp/.X11-unix/X${DISPLAY_NUM#:}" ] && break
  sleep 0.05
done
export DISPLAY="${DISPLAY_NUM}"
eval "$(dbus-launch --sh-syntax)" >/dev/null 2>&1 || true
openbox-session >/tmp/openbox.log 2>&1 &

# Event-driven watcher: keep Chrome/browser windows filling the full 1440x900 screen (eliminates right black strip
# when Chrome restores smaller saved bounds or launches with --window-size=1280,...).
if command -v xprop >/dev/null 2>&1 && command -v xdotool >/dev/null 2>&1; then
  (
    xprop -root -spy _NET_CLIENT_LIST 2>/dev/null | while read -r _; do
      for wid in $(xdotool search --onlyvisible --class "chrome|chromium|google-chrome" 2>/dev/null || true); do
        xdotool windowmove "$wid" 0 0 windowsize "$wid" "${SCREEN_W}" "${SCREEN_H}" 2>/dev/null || true
      done
    done
  ) &
  WATCHER_PID=$!
fi

# Start Chrome warm & full-screen with local CDP (127.0.0.1:9222) so Playwright MCP (`browser`) drives
# the exact visible browser on DISPLAY=:99 at DOM speed instead of slow pixel-by-pixel clicking.
if command -v google-chrome >/dev/null 2>&1; then
  google-chrome \
    --no-first-run \
    --no-default-browser-check \
    --disable-dev-shm-usage \
    --disable-background-networking \
    --disable-component-update \
    --disable-sync \
    --metrics-recording-only \
    --no-pings \
    --password-store=basic \
    --remote-debugging-address=127.0.0.1 \
    --remote-debugging-port=9222 \
    --user-data-dir=/home/eevee/.config/google-chrome \
    --window-position=0,0 \
    --window-size="${SCREEN_W},${SCREEN_H}" \
    --start-maximized \
    about:blank >/tmp/chrome.log 2>&1 &
  CHROME_PID=$!
fi

cleanup() {
  kill "${CHROME_PID:-}" "${WATCHER_PID:-}" "${X_PID}" 2>/dev/null || true
}
trap cleanup EXIT

exec node /app/services/vps-worker/dist/src/index.js
