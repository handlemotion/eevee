#!/usr/bin/env bash
set -euo pipefail

# Run inside a fresh Boat.dev sandbox to build Granola's base task snapshot.
# Adapted from handlemotion/dorks infra/snapshot/boat-install.sh.
# Boat sandboxes are Ubuntu 24.04 on x86_64 (https://docs.boat.dev/machines/tools).
#
# Usage:
#   boat new --type default --no-env --no-auto-stop   # prints <build-id>
#   boat scp infra/snapshot/boat-install.sh <build-id>:boat-install.sh
#   boat exec <build-id> -- bash boat-install.sh
#   boat snapshot <build-id> granola-base-$(date +%Y%m%d)
#
# Never store secrets or sign in to agy inside the base snapshot!
# Per-user Antigravity credentials are injected at task start for that user only.

test "$(uname -m)" = x86_64
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 18) ? 0 : 1)'

# Antigravity CLI (agy): Google's official checksum-verified installer.
# Placed in /usr/local/bin so any user or non-login shell finds it on PATH.
curl -fsSL https://antigravity.google/cli/install.sh | bash
sudo install -m 0755 "$HOME/.local/bin/agy" /usr/local/bin/agy

# Optional fallback coding agents (pinned to the same versions as handlemotion/dorks).
if [ "${INSTALL_EXTRA_AGENTS:-0}" = "1" ]; then
  sudo npm install -g @anthropic-ai/claude-code@2.1.330
  sudo npm install -g @openai/codex@0.166.0
fi

# GitHub CLI (pinned + sha256sum verified).
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cd "$work"

curl -fsSL -o gh.tgz https://github.com/cli/cli/releases/download/v2.102.0/gh_2.102.0_linux_amd64.tar.gz
echo "bb766f710eef8ede859c18578c72c327597cd4c8a85b06001b1f3843c6019386  gh.tgz" | sha256sum -c -
tar -xzf gh.tgz --strip-components=1
sudo install -m 0755 bin/gh /usr/bin/gh

# 1Password CLI (op) for vault-scoped Service Account logins during tasks.
curl -fsSL -o op.zip https://cache.agilebits.com/dist/1P/op2/pkg/v2.31.1/op_linux_amd64_v2.31.1.zip
python3 -c "import zipfile; zipfile.ZipFile('op.zip').extract('op', '.')"
sudo install -m 0755 op /usr/local/bin/op

# Verify every tool is installed and on PATH.
git --version
agy --version
/usr/bin/gh --version
/usr/local/bin/op --version
command -v flock >/dev/null

# Clean up installer script and any empty agy state so the snapshot has zero credentials.
rm -rf "$HOME/.gemini" "$HOME/boat-install.sh"
echo "Granola base snapshot ready (agy $(agy --version))"
