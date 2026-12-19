import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = dirname(here);
const swiftPkgDir = join(desktopDir, 'native', 'GranolaSettings');
const outDir = join(desktopDir, 'assets', 'native');
const outBin = join(outDir, 'GranolaSettings');

if (process.platform !== 'darwin') {
  console.log('[build-native-settings] Skipping native SwiftUI helper build on non-macOS platform.');
  process.exit(0);
}

if (!existsSync(join(swiftPkgDir, 'Package.swift'))) {
  throw new Error(`Missing Swift package at ${swiftPkgDir}`);
}

console.log('[build-native-settings] Compiling native SwiftUI GranolaSettings helper…');
execFileSync('swift', ['build', '--package-path', swiftPkgDir, '-c', 'release'], {
  stdio: 'inherit',
});

const builtBin = join(swiftPkgDir, '.build', 'release', 'GranolaSettings');
if (!existsSync(builtBin)) {
  throw new Error(`Expected built binary at ${builtBin}`);
}

mkdirSync(outDir, { recursive: true });
copyFileSync(builtBin, outBin);
chmodSync(outBin, 0o755);
console.log(`[build-native-settings] Installed helper binary to ${outBin}`);
