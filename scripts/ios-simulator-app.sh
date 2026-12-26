#!/usr/bin/env bash
# The iPhone simulator app for a Dorks simulator (simulator_install). The last line printed is its path.
# A compiled app with this checkout's native side (scripts/ios-simulator-key.mjs) is reused with this checkout's JavaScript put in,
# on this Linux machine, in about a minute: uncommitted changes included, nothing to push. Only a native side nobody compiled yet
# needs a macOS compile ("iPhone: native compile"): this script starts that run, says how to sleep until it ends (or use simulator_build
# on Run Cloud right away), and exits 75. --wait blocks instead.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

workflow=ios-native.yml
key="$(node scripts/ios-simulator-key.mjs)"
[[ "$key" =~ ^[0-9a-f]{20}$ ]] || { echo "Could not work out the native key." >&2; exit 1; }
artifact="ios-simulator-app-$key"
cache="${XDG_CACHE_HOME:-$HOME/.cache}/eevee/$artifact"

# The newest kept build of this native side, from this repository's own branches (never a fork's).
find_artifact() {
  gh api "repos/{owner}/{repo}/actions/artifacts?name=$artifact&per_page=100" \
    --jq '[.artifacts[] | select(.expired | not) | select(.workflow_run.head_repository_id == .workflow_run.repository_id)][0].id // empty'
}

# A run under way that will leave that build: the key is in the name of the runs this script starts.
find_run() {
  gh run list --workflow "$workflow" --limit 50 --json databaseId,status,displayTitle \
    --jq "[.[] | select(.status != \"completed\") | select(.displayTitle | endswith(\"$key\"))][0].databaseId // empty"
}

compile() {
  local run branch
  run="$(find_run)"
  if [[ -z "$run" ]]; then
    branch="$(git branch --show-current)"
    [[ -n "$branch" ]] || { echo "This native side needs a macOS build: check out a branch first (or use simulator_build on Run Cloud)." >&2; exit 1; }
    if [[ -n "$(git status --porcelain)" || "$(git ls-remote origin "refs/heads/$branch" | cut -f1)" != "$(git rev-parse HEAD)" ]]; then
      echo "This native side needs a macOS build, which compiles the pushed commit: commit and push $branch first (or call simulator_build on Run Cloud directly)." >&2
      exit 1
    fi
    gh workflow run "$workflow" --ref "$branch" -f "key=$key" >&2
    for _ in {1..20}; do
      sleep 3
      run="$(find_run)"
      [[ -z "$run" ]] || break
    done
    [[ -n "$run" ]] || { echo "The build did not start. See: gh run list --workflow $workflow" >&2; exit 1; }
  fi
  local url
  url="$(gh run view "$run" --json url --jq .url)"
  if [[ "${1:-}" != --wait ]]; then
    echo "The native side has no cached simulator build yet, so GitHub's macOS runner is compiling it: $url" >&2
    echo "You can either call simulator_build on Run Cloud immediately, or call run_wait with that URL and end your turn to sleep until it finishes." >&2
    echo "Without run_wait: run this with --wait in the background." >&2
    exit 75
  fi
  echo "Compiling in $url" >&2
  gh run watch "$run" --exit-status --interval 60 >/dev/null
}

if [[ ! -d "$cache/Eevee.app" ]]; then
  id="$(find_artifact)"
  if [[ -z "$id" ]]; then
    compile "${1:-}"
    id="$(find_artifact)"
    [[ -n "$id" ]] || { echo "The build left no $artifact." >&2; exit 1; }
  fi
  mkdir -p "$(dirname "$cache")"
  part="$(mktemp -d "$cache.XXXXXX")"
  gh api "repos/{owner}/{repo}/actions/artifacts/$id/zip" >"$part/app.zip"
  unzip -q "$part/app.zip" -d "$part"
  tar -xzf "$part/Eevee-simulator.tar.gz" -C "$part"
  rm "$part/app.zip" "$part/Eevee-simulator.tar.gz"
  rm -rf "$cache"
  mv "$part" "$cache"
fi

# What Xcode's bundle phases do (react-native-xcode.sh, expo-constants, expo-updates), into a copy of the compiled app.
echo "Putting this checkout's JavaScript into the compiled app $key" >&2
out="$(mktemp -d)"
cp -R "$cache/Eevee.app" "$out/"
app="$out/Eevee.app"
case "$(uname -s)" in Darwin) hermes=osx-bin ;; *) hermes=linux64-bin ;; esac
read -r entry hermesc app_config updates_res < <(
  node -e '
    const path = require("node:path");
    const { createRequire } = require("node:module");
    const req = createRequire(path.resolve("apps/mobile/package.json"));
    const rnReq = createRequire(req.resolve("react-native/package.json"));
    const entry = req.resolve("expo-router/entry.js");
    const hermesPkg = path.dirname(rnReq.resolve("hermes-compiler/package.json"));
    const hermesc = path.join(hermesPkg, "hermesc", process.argv[1], "hermesc");
    const appConfig = path.join(path.dirname(req.resolve("expo-constants/package.json")), "scripts/getAppConfig.js");
    const updatesRes = path.join(path.dirname(req.resolve("expo-updates/package.json")), "utils/build/createUpdatesResources.js");
    console.log([entry, hermesc, appConfig, updatesRes].join(" "));
  ' "$hermes"
)
trap 'tail -40 "$out/log" >&2' ERR
{
  pnpm --filter @eevee/shared build
  cd apps/mobile
  export NODE_ENV=production
  rm -rf "$app/assets"
  npx expo export:embed --platform ios --dev false --minify false --entry-file "$entry" \
    --bundle-output "$out/main.js" --assets-dest "$app"
  "$hermesc" -emit-binary -max-diagnostic-width=80 -O -out "$out/main.jsbundle" "$out/main.js"
  mkdir -p "$app/EXConstants.bundle" "$app/EXUpdates.bundle"
  node "$app_config" "$PWD" "$app/EXConstants.bundle"
  node "$updates_res" ios "$PWD" "$app/EXUpdates.bundle" all "$entry" production
} >"$out/log" 2>&1
trap - ERR
# Hermes refuses bytecode of another version at launch: the first 12 bytes are its magic and version.
cmp -s -n 12 "$out/main.jsbundle" "$app/main.jsbundle" || { echo "This hermesc writes another bytecode version than the compiled app runs." >&2; exit 1; }
mv "$out/main.jsbundle" "$app/main.jsbundle"
tar -czf "$out/Eevee-simulator.tar.gz" -C "$out" Eevee.app
rm -rf "$app" "$out/main.js"
echo "$out/Eevee-simulator.tar.gz"
