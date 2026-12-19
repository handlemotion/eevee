#!/usr/bin/env bash
set -euo pipefail

# Granola v1 macOS installer
# Builds Granola.app with the offline "Hey Granola" wake-word model bundled,
# ad-hoc signs it for local macOS Microphone & Keychain permissions, installs
# it into /Applications/Granola.app, and launches it into the menu bar.
#
# Usage:
#   ./apps/desktop/scripts/install-mac.sh          # build, install to /Applications, launch
#   ./apps/desktop/scripts/install-mac.sh --dmg    # also produce a distributable .dmg & .zip

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "This installer must be run on macOS (Darwin)." >&2
  exit 1
fi

if command -v pnpm >/dev/null 2>&1; then
  PNPM=(pnpm)
elif command -v corepack >/dev/null 2>&1; then
  export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
  PNPM=(corepack pnpm)
else
  echo "Neither pnpm nor corepack was found in PATH. Install Node.js (>=20.11) or pnpm first." >&2
  exit 1
fi

BUILD_DMG=false
for arg in "$@"; do
  if [[ "$arg" == "--dmg" ]]; then
    BUILD_DMG=true
  fi
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DESKTOP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${DESKTOP_DIR}/../.." && pwd)"

cd "${REPO_ROOT}"

echo "==> Installing workspace dependencies..."
"${PNPM[@]}" install

echo "==> Building @granola/shared..."
"${PNPM[@]}" --filter @granola/shared build

if [[ "${BUILD_DMG}" == "true" ]]; then
  echo "==> Packaging macOS .app, .dmg, and .zip..."
  "${PNPM[@]}" --filter @granola/desktop dist:mac
else
  echo "==> Packaging macOS Granola.app..."
  "${PNPM[@]}" --filter @granola/desktop dist:mac:dir
fi

ARCH="$(uname -m)"
if [[ "${ARCH}" == "arm64" ]]; then
  APP_SRC="${DESKTOP_DIR}/release/mac-arm64/Granola.app"
else
  APP_SRC="${DESKTOP_DIR}/release/mac/Granola.app"
fi

if [[ ! -d "${APP_SRC}" ]]; then
  APP_SRC="$(find "${DESKTOP_DIR}/release" -maxdepth 3 -name 'Granola.app' -type d | head -n 1 || true)"
fi

if [[ -z "${APP_SRC}" || ! -d "${APP_SRC}" ]]; then
  echo "Could not find built Granola.app under ${DESKTOP_DIR}/release" >&2
  exit 1
fi

echo "==> Installing ${APP_SRC} to /Applications/Granola.app..."
pkill -x Granola 2>/dev/null || true
rm -rf /Applications/Granola.app
ditto "${APP_SRC}" /Applications/Granola.app

SIGN_IDENTITY="${GRANOLA_SIGN_IDENTITY:-}"
if [[ -z "${SIGN_IDENTITY}" ]]; then
  SIGN_IDENTITY="$(security find-identity -v -p codesigning 2>/dev/null \
    | sed -n 's/.*"\(Developer ID Application:[^"]*\)".*/\1/p' | head -n 1 || true)"
fi
if [[ -z "${SIGN_IDENTITY}" ]]; then
  SIGN_IDENTITY="$(security find-identity -v -p codesigning 2>/dev/null \
    | sed -n 's/.*"\(Apple Development:[^"]*\)".*/\1/p' | head -n 1 || true)"
fi
if [[ -z "${SIGN_IDENTITY}" ]]; then
  SIGN_IDENTITY="-"
fi

if [[ "${SIGN_IDENTITY}" == "-" ]]; then
  echo "==> Ad-hoc signing /Applications/Granola.app (no codesigning identity found; macOS may re-prompt for Keychain/Microphone on updates)..."
else
  echo "==> Signing /Applications/Granola.app with stable identity: ${SIGN_IDENTITY}..."
fi
# Sign nested native helper bundle first, then deep-sign the app bundle.
if [[ -d "/Applications/Granola.app/Contents/Resources/native/GranolaSettings.app" ]]; then
  codesign --force --deep --sign "${SIGN_IDENTITY}" "/Applications/Granola.app/Contents/Resources/native/GranolaSettings.app"
elif [[ -f "/Applications/Granola.app/Contents/Resources/native/GranolaSettings" ]]; then
  codesign --force --sign "${SIGN_IDENTITY}" "/Applications/Granola.app/Contents/Resources/native/GranolaSettings"
fi
codesign --force --deep --sign "${SIGN_IDENTITY}" /Applications/Granola.app
xattr -dr com.apple.quarantine /Applications/Granola.app 2>/dev/null || true

echo "==> Launching Granola in your menu bar..."
open -a /Applications/Granola.app

echo ""
echo "Granola is installed at /Applications/Granola.app and running in your menu bar."
if [[ "${BUILD_DMG}" == "true" ]]; then
  echo "Distributable DMG/ZIP artifacts:"
  ls -lh "${DESKTOP_DIR}"/release/*.dmg "${DESKTOP_DIR}"/release/*.zip 2>/dev/null || true
fi
