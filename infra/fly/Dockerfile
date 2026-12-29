# Persistent scale-to-zero Fly.io Machine for Eevee cloud tasks.
# Default image ships only the hosted Eevee task engine (`runner: 'eevee'`) with
# agent-browser + Playwright MCP + cua-driver MCP + Google Chrome + TigerVNC (:99).
# Legacy BYOS CLIs (@anthropic-ai/claude-code, @openai/codex, agy) are gated behind
# `--build-arg INCLUDE_BYOS_CLIS=1` to trim ~450-650 MB of layers and speed up cold wakes.

FROM ubuntu:24.04

ARG INCLUDE_BYOS_CLIS=0

ENV DEBIAN_FRONTEND=noninteractive
ENV DISPLAY=:99
ENV EEVEE_DISPLAY=:99
ENV EEVEE_WORKSPACE=/data/workspace
ENV EEVEE_WORKER_STATE_DIR=/data/worker-state
ENV EEVEE_IDLE_SHUTDOWN_SECONDS=180
ENV EEVEE_MAX_UPTIME_SECONDS=3600
ENV EEVEE_WORKER_CONCURRENCY=2

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl gnupg git jq unzip python3 python3-venv python3-pip \
    ripgrep sqlite3 x11-utils ffmpeg \
    tigervnc-standalone-server openbox dbus-x11 at-spi2-core xdotool scrot \
    novnc websockify \
    fonts-liberation fonts-noto-color-emoji \
  && rm -rf /var/lib/apt/lists/*

# uv (fast standalone Python package/tool manager; lets Eevee install Python tools into /data without root)
RUN curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin sh

# Windows fill the screen, so the live view never shows a small window on a black desktop.
RUN sed -i 's#^</applications>#<application class="*"><maximized>yes</maximized></application>\n<application type="normal"><maximized>yes</maximized></application>\n</applications>#' /etc/xdg/openbox/rc.xml \
  && grep -q '<maximized>yes</maximized></application>' /etc/xdg/openbox/rc.xml

# Node.js 22 + pnpm
RUN curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
  && apt-get install -y --no-install-recommends nodejs \
  && corepack enable \
  && (corepack prepare pnpm@12.29.0 --activate || npm install -g pnpm) \
  && rm -rf /var/lib/apt/lists/*

# Google Chrome Stable (x86_64)
RUN curl -fsSL -o /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb \
  && apt-get update \
  && apt-get install -y --no-install-recommends /tmp/chrome.deb \
  && rm -f /tmp/chrome.deb \
  && rm -rf /var/lib/apt/lists/*

# GitHub CLI (gh)
RUN mkdir -p -m 755 /etc/apt/keyrings \
  && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
  && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update && apt-get install -y --no-install-recommends gh \
  && rm -rf /var/lib/apt/lists/*

# 1Password CLI (op)
RUN tmp_op="$(mktemp -d)" \
  && curl -fsSL -o "$tmp_op/op.zip" "https://cache.agilebits.com/dist/1P/op2/pkg/v2.31.1/op_linux_amd64_v2.31.1.zip" \
  && python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extract('op', sys.argv[2])" "$tmp_op/op.zip" "$tmp_op" \
  && install -m 0755 "$tmp_op/op" /usr/local/bin/op \
  && rm -rf "$tmp_op"

# Playwright MCP and Vercel agent-browser (fast Rust CDP CLI) — always installed for `runner: 'eevee'`.
RUN PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install -g @playwright/mcp agent-browser \
  && npm cache clean --force \
  && rm -rf /root/.npm /tmp/npm-*

# Optional legacy BYOS CLIs (Claude Code, OpenAI Codex, Google Antigravity CLI).
# Omitted by default (`INCLUDE_BYOS_CLIS=0`) to keep the Fly image lean and cold boots fast.
RUN if [ "$INCLUDE_BYOS_CLIS" = "1" ]; then \
      PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install -g @anthropic-ai/claude-code @openai/codex \
      && npm cache clean --force \
      && rm -rf /root/.npm /tmp/npm-* \
      && curl -fsSL https://antigravity.google/cli/install.sh | bash \
      && if [ -f /root/.local/bin/agy ] && [ ! -f /usr/local/bin/agy ]; then \
           install -m 0755 /root/.local/bin/agy /usr/local/bin/agy; \
         fi; \
    fi

# cua-driver (computer-use MCP server)
RUN tmp_cua="$(mktemp)" \
  && curl -fsSL https://cua.ai/driver/install.sh -o "$tmp_cua" \
  && CUA_DRIVER_RS_HOME=/opt/cua-driver bash "$tmp_cua" --bin-dir /usr/local/bin --no-modify-path --no-permissions \
  && rm -f "$tmp_cua" \
  && chmod -R a+rX /opt/cua-driver

# Non-root user required for Claude Code (--dangerously-skip-permissions) and Chrome sandboxing
RUN useradd -m -s /bin/bash eevee

# Build @eevee/shared and @eevee/vps-worker from monorepo.
# `chown -R /app` runs in the install layer (never after) to avoid duplicating `node_modules` via OverlayFS copy-up.
WORKDIR /app
COPY --chown=eevee:eevee package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY --chown=eevee:eevee packages/shared/package.json packages/shared/tsconfig.json ./packages/shared/
COPY --chown=eevee:eevee services/vps-worker/package.json services/vps-worker/tsconfig.json ./services/vps-worker/
RUN (pnpm install --filter @eevee/shared... --filter @eevee/vps-worker... --frozen-lockfile || \
     pnpm install --filter @eevee/shared... --filter @eevee/vps-worker...) \
  && chown -R eevee:eevee /app \
  && rm -rf /root/.local/share/pnpm/store /root/.cache

COPY --chown=eevee:eevee packages/shared/src ./packages/shared/src
COPY --chown=eevee:eevee services/vps-worker/src ./services/vps-worker/src
RUN pnpm --filter @eevee/shared run build && pnpm --filter @eevee/vps-worker run build \
  && chown -R eevee:eevee /app/packages/shared/dist /app/services/vps-worker/dist

COPY infra/fly/entrypoint.sh /usr/local/bin/eevee-fly-entrypoint
RUN chmod 0755 /usr/local/bin/eevee-fly-entrypoint

# Verify every prebuilt CLI and worker artifact is present and executable before shipping the image.
RUN set -eu; \
  for bin in node pnpm git gh op rg uv sqlite3 python3 ffmpeg google-chrome Xtigervnc cua-driver playwright-mcp agent-browser; do \
    command -v "$bin" >/dev/null 2>&1 || { echo "Missing required binary: $bin" >&2; exit 1; }; \
  done; \
  if [ "$INCLUDE_BYOS_CLIS" = "1" ]; then \
    for bin in claude codex agy; do \
      command -v "$bin" >/dev/null 2>&1 || { echo "Missing optional BYOS binary: $bin" >&2; exit 1; }; \
    done; \
  fi; \
  test -f /app/services/vps-worker/dist/src/index.js; \
  test -x /usr/local/bin/eevee-fly-entrypoint

ENTRYPOINT ["/usr/local/bin/eevee-fly-entrypoint"]
