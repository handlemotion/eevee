#!/usr/bin/env bash
set -euo pipefail

# Provision a persistent Ubuntu 24.04 x86_64 VPS (e.g. Hetzner CPX21 / CX32)
# as an always-on Eevee Cloud Worker with:
#   - Claude Code CLI (primary task engine)
#   - cua-driver MCP + TigerVNC (:99) + Openbox + Google Chrome (real persistent browser)
#   - Localhost-only noVNC (127.0.0.1:6080) for optional Tailscale/SSH visual login
#   - systemd units for both virtual desktop and @eevee/vps-worker
#
# Usage (as your normal user with sudo, e.g. `ubuntu` or `eevee`):
#   curl -fsSL https://raw.githubusercontent.com/handlemotion/eevee/main/infra/vps/setup-ubuntu.sh | bash
#   # or from a cloned repo:
#   bash infra/vps/setup-ubuntu.sh

WORKER_USER="${EEVEE_UNIX_USER:-$(id -un)}"
WORKER_HOME="$(eval echo "~${WORKER_USER}")"
REPO_DIR="${EEVEE_REPO_DIR:-${WORKER_HOME}/eevee}"
REPO_URL="${EEVEE_REPO_URL:-https://github.com/handlemotion/eevee.git}"
DISPLAY_NUM="${EEVEE_DISPLAY:-:99}"
SCREEN_GEOM="${EEVEE_SCREEN_GEOM:-1440x900x24}"

if [ "$(uname -m)" != "x86_64" ]; then
  echo "Warning: cua-driver & Chrome packages below assume x86_64 Linux (detected $(uname -m))." >&2
fi

echo "==> Installing base OS packages + TigerVNC virtual desktop + noVNC..."
sudo apt-get update -y
sudo apt-get install -y \
  ca-certificates curl gnupg git jq unzip python3 \
  tigervnc-standalone-server openbox dbus-x11 at-spi2-core xdotool scrot \
  novnc websockify \
  fonts-liberation fonts-noto-color-emoji

# Windows fill the screen, so the live view never shows a small window on a black desktop.
if ! grep -q '<maximized>yes</maximized></application>' /etc/xdg/openbox/rc.xml; then
  sudo sed -i 's#^</applications>#<application type="normal"><maximized>yes</maximized></application>\n</applications>#' /etc/xdg/openbox/rc.xml
fi

if ! command -v node >/dev/null 2>&1 || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; then
  echo "==> Installing Node.js 22..."
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi

if ! command -v pnpm >/dev/null 2>&1; then
  echo "==> Enabling pnpm via corepack..."
  sudo corepack enable
  corepack prepare pnpm@12.29.0 --activate || sudo npm install -g pnpm
fi

if ! command -v google-chrome >/dev/null 2>&1; then
  echo "==> Installing Google Chrome Stable..."
  tmp_chrome="$(mktemp -d)"
  curl -fsSL -o "${tmp_chrome}/chrome.deb" https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
  sudo apt-get install -y "${tmp_chrome}/chrome.deb"
  rm -rf "${tmp_chrome}"
fi

if ! command -v gh >/dev/null 2>&1; then
  echo "==> Installing GitHub CLI (gh)..."
  sudo mkdir -p -m 755 /etc/apt/keyrings
  curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | sudo tee /etc/apt/keyrings/githubcli-archive-keyring.gpg >/dev/null
  sudo chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | sudo tee /etc/apt/sources.list.d/github-cli.list >/dev/null
  sudo apt-get update -y && sudo apt-get install -y gh
fi

if ! command -v op >/dev/null 2>&1; then
  echo "==> Installing 1Password CLI (op)..."
  tmp_op="$(mktemp -d)"
  curl -fsSL -o "${tmp_op}/op.zip" "https://cache.agilebits.com/dist/1P/op2/pkg/v2.31.1/op_linux_amd64_v2.31.1.zip"
  python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extract('op', sys.argv[2])" "${tmp_op}/op.zip" "${tmp_op}"
  sudo install -m 0755 "${tmp_op}/op" /usr/local/bin/op
  rm -rf "${tmp_op}"
fi

echo "==> Installing Claude Code CLI (@anthropic-ai/claude-code)..."
sudo npm install -g @anthropic-ai/claude-code

if [ "${INSTALL_CODEX:-0}" = "1" ]; then
  echo "==> Installing OpenAI Codex CLI (@openai/codex)..."
  sudo npm install -g @openai/codex
fi

if [ "${INSTALL_AGY:-0}" = "1" ]; then
  echo "==> Installing Antigravity CLI (agy)..."
  curl -fsSL https://antigravity.google/cli/install.sh | bash
  if [ -f "${WORKER_HOME}/.local/bin/agy" ]; then
    sudo install -m 0755 "${WORKER_HOME}/.local/bin/agy" /usr/local/bin/agy
  fi
fi

if ! command -v cua-driver >/dev/null 2>&1; then
  echo "==> Installing cua-driver..."
  tmp_cua="$(mktemp)"
  curl -fsSL https://cua.ai/driver/install.sh -o "${tmp_cua}"
  bash "${tmp_cua}" --no-connect --no-test
  rm -f "${tmp_cua}"
  if [ -f "${WORKER_HOME}/.local/bin/cua-driver" ] && [ ! -f /usr/local/bin/cua-driver ]; then
    sudo install -m 0755 "${WORKER_HOME}/.local/bin/cua-driver" /usr/local/bin/cua-driver
  fi
fi

echo "==> Cloning / updating Eevee repo & building @eevee/vps-worker..."
if [ -d "${REPO_DIR}/.git" ]; then
  git -C "${REPO_DIR}" pull --ff-only
else
  git clone "${REPO_URL}" "${REPO_DIR}"
fi
cd "${REPO_DIR}"
pnpm install --frozen-lockfile || pnpm install
pnpm --filter @eevee/shared run build
pnpm --filter @eevee/vps-worker run build

mkdir -p "${WORKER_HOME}/eevee-workspace" "${WORKER_HOME}/.eevee-worker"

echo "==> Writing virtual desktop launcher (/usr/local/bin/eevee-desktop-session)..."
sudo tee /usr/local/bin/eevee-desktop-session >/dev/null <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
DISPLAY_NUM="${EEVEE_DISPLAY:-:99}"
SCREEN_GEOM="${EEVEE_SCREEN_GEOM:-1440x900x24}"

# The X server is its own VNC server, strictly on localhost (access via Tailscale or `ssh -L 6080:127.0.0.1:6080`).
Xtigervnc "${DISPLAY_NUM}" -geometry "${SCREEN_GEOM%x*}" -depth "${SCREEN_GEOM##*x}" -rfbport 5900 -localhost \
  -SecurityTypes None -AlwaysShared -AcceptSetDesktopSize=0 -FrameRate 30 -ac -noreset +extension GLX &
X_PID=$!
trap 'kill ${X_PID} ${NOVNC_PID:-} 2>/dev/null || true' EXIT

sleep 1
export DISPLAY="${DISPLAY_NUM}"
eval "$(dbus-launch --sh-syntax)" || true
openbox-session &

websockify --web=/usr/share/novnc/ 127.0.0.1:6080 127.0.0.1:5900 >/dev/null 2>&1 &
NOVNC_PID=$!

wait "${X_PID}"
EOF
sudo chmod 0755 /usr/local/bin/eevee-desktop-session

echo "==> Creating /etc/eevee-worker.env (if missing)..."
if [ ! -f /etc/eevee-worker.env ]; then
  sudo tee /etc/eevee-worker.env >/dev/null <<EOF
# Required: paste token from Eevee Settings -> VPS Cloud Worker (or POST /v1/computers/token)
EEVEE_SERVER_URL=https://eevee.work
EEVEE_TOKEN=
EEVEE_WORKER_NAME=Hetzner VPS
EEVEE_WORKSPACE=${WORKER_HOME}/eevee-workspace
EEVEE_DISPLAY=${DISPLAY_NUM}
EEVEE_WORKER_CONCURRENCY=2
EOF
  sudo chown "${WORKER_USER}:${WORKER_USER}" /etc/eevee-worker.env
  sudo chmod 0600 /etc/eevee-worker.env
fi

echo "==> Installing systemd services..."
sudo tee /etc/systemd/system/eevee-desktop.service >/dev/null <<EOF
[Unit]
Description=Eevee Virtual Desktop (TigerVNC + Openbox + localhost noVNC)
After=network-online.target

[Service]
Type=simple
User=${WORKER_USER}
Environment=HOME=${WORKER_HOME}
Environment=EEVEE_DISPLAY=${DISPLAY_NUM}
Environment=EEVEE_SCREEN_GEOM=${SCREEN_GEOM}
ExecStart=/usr/local/bin/eevee-desktop-session
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

sudo tee /etc/systemd/system/eevee-worker.service >/dev/null <<EOF
[Unit]
Description=Eevee Persistent VPS Cloud Task Worker
After=network-online.target eevee-desktop.service
Wants=eevee-desktop.service

[Service]
Type=simple
User=${WORKER_USER}
WorkingDirectory=${REPO_DIR}
Environment=HOME=${WORKER_HOME}
Environment=NODE_ENV=production
EnvironmentFile=/etc/eevee-worker.env
ExecStart=/usr/bin/node ${REPO_DIR}/services/vps-worker/dist/src/index.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now eevee-desktop.service

echo ""
echo "================================================================"
echo "Eevee VPS setup complete!"
echo "Next steps:"
echo "  1. Sign into Claude Code once (or connect Claude in Eevee Settings):"
echo "       claude login"
echo "  2. Edit /etc/eevee-worker.env and paste your EEVEE_TOKEN:"
echo "       nano /etc/eevee-worker.env"
echo "  3. Start the worker:"
echo "       sudo systemctl enable --now eevee-worker.service"
echo "       journalctl -u eevee-worker.service -f"
echo "  4. (Optional) View the persistent desktop / sign into Chrome:"
echo "       ssh -L 6080:127.0.0.1:6080 ${WORKER_USER}@<your-vps-ip>"
echo "       Open http://127.0.0.1:6080/vnc.html"
echo "================================================================"
