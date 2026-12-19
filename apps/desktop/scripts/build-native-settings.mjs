import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = dirname(here);
const swiftPkgDir = join(desktopDir, 'native', 'GranolaSettings');
const outDir = join(desktopDir, 'assets', 'native');
const appBundleDir = join(outDir, 'GranolaSettings.app');
const contentsDir = join(appBundleDir, 'Contents');
const macOSDir = join(contentsDir, 'MacOS');
const resourcesDir = join(contentsDir, 'Resources');
const outBin = join(macOSDir, 'GranolaSettings');

if (process.platform !== 'darwin') {
  console.log('[build-native-settings] Skipping native SwiftUI helper build on non-macOS platform.');
  process.exit(0);
}

if (!existsSync(join(swiftPkgDir, 'Package.swift'))) {
  throw new Error(`Missing Swift package at ${swiftPkgDir}`);
}

console.log('[build-native-settings] Compiling native SwiftUI GranolaSettings helper (macOS 26+ Liquid Glass)…');
execFileSync('swift', ['build', '--package-path', swiftPkgDir, '-c', 'release'], {
  stdio: 'inherit',
});

const builtBin = join(swiftPkgDir, '.build', 'release', 'GranolaSettings');
if (!existsSync(builtBin)) {
  throw new Error(`Expected built binary at ${builtBin}`);
}

// Wrap as a real .app bundle with Info.plist so macOS 26/27 activates full
// native Liquid Glass chrome (floating sidebar, glass toolbar capsules, buttons,
// toggles) and displays "Granola" with the app icon in the Dock and Cmd-Tab.
rmSync(outDir, { recursive: true, force: true });
mkdirSync(macOSDir, { recursive: true });
mkdirSync(resourcesDir, { recursive: true });

copyFileSync(builtBin, outBin);
chmodSync(outBin, 0o755);

const iconPng = join(desktopDir, 'assets', 'icon.png');
if (existsSync(iconPng)) {
  copyFileSync(iconPng, join(resourcesDir, 'icon.png'));
}

const desktopPkg = JSON.parse(readFileSync(join(desktopDir, 'package.json'), 'utf8'));
const appVersion = typeof desktopPkg.version === 'string' ? desktopPkg.version : '0.1.0';

const infoPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>Granola</string>
  <key>CFBundleExecutable</key>
  <string>GranolaSettings</string>
  <key>CFBundleIconFile</key>
  <string>icon.png</string>
  <key>CFBundleIdentifier</key>
  <string>com.handlemotion.granola.settings</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Granola</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${appVersion}</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>26.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSMicrophoneUsageDescription</key>
  <string>Granola uses your microphone for local wake-word spotting and full-duplex Gemini Live voice conversations.</string>
  <key>NSPrincipalClass</key>
  <string>NSApplication</string>
</dict>
</plist>
`;

writeFileSync(join(contentsDir, 'Info.plist'), infoPlist, 'utf8');
console.log(`[build-native-settings] Installed helper bundle to ${appBundleDir}`);
