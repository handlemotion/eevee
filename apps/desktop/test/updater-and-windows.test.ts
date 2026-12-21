import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSubprocessEnv } from '../src/mcp/client.js';
import {
  UpdateController,
  buildReleaseUrl,
  compareSemver,
  parseLatestMacYml,
  parseSemver,
  resolveMacAppBundlePath,
  selectMacZipAsset,
  verifySha256Digest,
  verifySha512Base64,
  type AutoUpdaterLike,
  type GitHubReleaseAsset,
  type MacZipInstaller,
  type StagedMacUpdate,
  type UpdateStatus,
} from '../src/updater.js';

const here = dirname(fileURLToPath(import.meta.url));
const assetsDir = join(here, '..', 'assets');

class FakeAutoUpdater extends EventEmitter implements AutoUpdaterLike {
  autoDownload = false;
  autoInstallOnAppQuit = false;
  allowPrerelease = true;
  checkCalls = 0;
  downloadCalls = 0;
  quitAndInstallCalls: Array<{ isSilent?: boolean; isForceRunAfter?: boolean }> = [];
  nextCheckError: Error | undefined;

  async checkForUpdates(): Promise<unknown> {
    this.checkCalls += 1;
    if (this.nextCheckError) {
      throw this.nextCheckError;
    }
    this.emit('checking-for-update');
    return undefined;
  }

  async downloadUpdate(): Promise<unknown> {
    this.downloadCalls += 1;
    return undefined;
  }

  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void {
    this.quitAndInstallCalls.push({ isSilent, isForceRunAfter });
  }
}

test('semver parsing, comparison, and GitHub release URLs handle desktop-v tags', () => {
  assert.deepEqual(parseSemver('desktop-v0.2.1'), { major: 0, minor: 2, patch: 1, pre: '' });
  assert.deepEqual(parseSemver('v1.0.0-rc.1'), { major: 1, minor: 0, patch: 0, pre: 'rc.1' });
  assert.equal(compareSemver('0.2.0', '0.1.0') > 0, true);
  assert.equal(compareSemver('desktop-v0.1.1', '0.1.0') > 0, true);
  assert.equal(compareSemver('0.1.0', '0.1.0'), 0);
  assert.equal(compareSemver('0.1.0-beta.1', '0.1.0') < 0, true);
  assert.equal(
    buildReleaseUrl('0.2.0'),
    'https://github.com/handlemotion/eevee/releases/tag/desktop-v0.2.0',
  );
  assert.equal(
    buildReleaseUrl('desktop-v0.3.1'),
    'https://github.com/handlemotion/eevee/releases/tag/desktop-v0.3.1',
  );
  assert.equal(buildReleaseUrl(), 'https://github.com/handlemotion/eevee/releases/latest');
});

test('UpdateController auto-downloads updates and installs on restart', async () => {
  const fake = new FakeAutoUpdater();
  const statuses: UpdateStatus[] = [];
  const notifications: Array<{ title: string; body: string }> = [];
  let beforeQuitCalled = false;

  const controller = new UpdateController({
    currentVersion: '0.1.0',
    isPackaged: true,
    platform: 'win32',
    autoUpdater: fake,
    initialDelayMs: 60_000,
    onStatusChange: (status) => statuses.push(status),
    onNotify: (title, body) => notifications.push({ title, body }),
    onOpenExternal: () => undefined,
    onBeforeQuitAndInstall: () => {
      beforeQuitCalled = true;
    },
  });

  controller.start();
  assert.equal(fake.autoDownload, true);
  assert.equal(fake.autoInstallOnAppQuit, true);
  assert.equal(fake.allowPrerelease, false);

  await controller.checkForUpdates(false);
  fake.emit('update-available', { version: '0.2.0' });
  fake.emit('download-progress', { percent: 54.6 });
  fake.emit('update-downloaded', { version: '0.2.0' });

  assert.equal(controller.getStatus().phase, 'downloaded');
  assert.equal(notifications.length, 1);
  assert.match(notifications[0]!.title, /0\.2\.0/);

  await controller.installOrOpenUpdate();
  assert.equal(beforeQuitCalled, true);
  assert.deepEqual(fake.quitAndInstallCalls, [{ isSilent: true, isForceRunAfter: true }]);

  controller.dispose();
});

test('UpdateController on macOS ignores Squirrel.Mac, parses latest-mac.yml, stages in background, and restarts in place', async () => {
  const fakeAutoUpdater = new FakeAutoUpdater();
  const openedUrls: string[] = [];
  const phases: UpdateStatus['phase'][] = [];
  const appliedCalls: Array<{ staged: StagedMacUpdate; relaunch?: boolean }> = [];
  let stagedAsset: GitHubReleaseAsset | undefined;
  let beforeQuitCalled = false;
  let quitCalled = false;

  const latestMacYml = [
    'version: 0.14.0',
    'files:',
    '  - url: Eevee-0.14.0-arm64-mac.zip',
    '    sha512: abc123==',
    '    size: 134793516',
    '  - url: Eevee-0.14.0-arm64.dmg',
    '    sha512: def456==',
    '    size: 139949533',
    'path: Eevee-0.14.0-arm64-mac.zip',
    'sha512: abc123==',
  ].join('\n');

  const parsed = parseLatestMacYml(latestMacYml);
  assert.equal(parsed?.version, '0.14.0');
  assert.equal(parsed?.assets.length, 2);
  assert.equal(verifySha512Base64('abc123==', 'abc123=='), true);
  assert.equal(verifySha512Base64('abc123==', 'wrong=='), false);

  let resolveStage!: (staged: StagedMacUpdate) => void;
  const stageDone = new Promise<StagedMacUpdate>((resolve) => {
    resolveStage = resolve;
  });

  const fakeInstaller: MacZipInstaller = {
    canInstallInPlace: () => true,
    async stageUpdate({ asset, version, onProgress, onExtracting }) {
      stagedAsset = asset;
      onProgress(45);
      onProgress(100);
      onExtracting();
      const staged: StagedMacUpdate = {
        version,
        stagingDir: '/tmp/eevee-update-test',
        newAppPath: '/tmp/eevee-update-test/extracted/Eevee.app',
        targetAppPath: '/Applications/Eevee.app',
      };
      resolveStage(staged);
      return staged;
    },
    applyStagedUpdate(staged, opts) {
      appliedCalls.push({ staged, relaunch: opts?.relaunch });
    },
    async downloadAndInstall() {
      throw new Error('should not be called when already staged');
    },
  };

  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/latest-mac.yml')) {
      return new Response(latestMacYml, { status: 200, headers: { 'content-type': 'text/yaml' } });
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  const controller = new UpdateController({
    currentVersion: '0.13.0',
    isPackaged: true,
    platform: 'darwin',
    arch: 'arm64',
    autoUpdater: fakeAutoUpdater,
    macZipInstaller: fakeInstaller,
    fetchImpl: fakeFetch,
    initialDelayMs: 60_000,
    onStatusChange: (status) => phases.push(status.phase),
    onOpenExternal: (url) => {
      openedUrls.push(url);
    },
    onBeforeQuitAndInstall: () => {
      beforeQuitCalled = true;
    },
    onQuitForInstall: () => {
      quitCalled = true;
    },
  });

  controller.start();
  await controller.checkForUpdates(false);
  await stageDone;
  // Flush microtasks so stageMacUpdateInBackground finishes updating status to 'downloaded'.
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(fakeAutoUpdater.checkCalls, 0, 'macOS must not invoke electron-updater/Squirrel.Mac');
  assert.equal(stagedAsset?.name, 'Eevee-0.14.0-arm64-mac.zip');
  assert.equal(stagedAsset?.sha512, 'abc123==');
  assert.equal(controller.getStatus().phase, 'downloaded');

  await controller.installOrOpenUpdate();
  assert.equal(appliedCalls.length, 1);
  assert.equal(appliedCalls[0]!.relaunch, true);
  assert.equal(beforeQuitCalled, true);
  assert.equal(quitCalled, true);
  assert.deepEqual(openedUrls, []);
  assert.ok(phases.includes('downloading'));
  assert.ok(phases.includes('installing'));
  assert.ok(phases.includes('downloaded'));

  controller.dispose();
});

test('UpdateController on macOS ignores releases whose zip asset is not uploaded yet', async () => {
  const openedUrls: string[] = [];

  const fakeInstaller: MacZipInstaller = {
    canInstallInPlace: () => true,
    async downloadAndInstall() {
      throw new Error('should not be called');
    },
  };

  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/latest-mac.yml')) {
      return new Response('Not Found', { status: 404 });
    }
    return new Response(
      JSON.stringify({
        tag_name: 'desktop-v0.14.0',
        html_url: 'https://github.com/handlemotion/eevee/releases/tag/desktop-v0.14.0',
        assets: [],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const controller = new UpdateController({
    currentVersion: '0.13.0',
    isPackaged: true,
    platform: 'darwin',
    arch: 'arm64',
    macZipInstaller: fakeInstaller,
    fetchImpl: fakeFetch,
    initialDelayMs: 60_000,
    onStatusChange: () => undefined,
    onOpenExternal: (url) => {
      openedUrls.push(url);
    },
  });

  controller.start();
  const status = await controller.checkForUpdates(true);
  assert.equal(status.phase, 'up-to-date');
  assert.deepEqual(openedUrls, []);

  controller.dispose();
});

test('UpdateController on macOS retries in-place install on error instead of opening GitHub', async () => {
  const openedUrls: string[] = [];
  let attempts = 0;
  let quitCalled = false;

  const fakeInstaller: MacZipInstaller = {
    canInstallInPlace: () => true,
    async downloadAndInstall({ onProgress, onExtracting }) {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('transient network error');
      }
      onProgress(100);
      onExtracting();
    },
  };

  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/latest-mac.yml')) {
      return new Response(
        'version: 0.14.0\nfiles:\n  - url: Eevee-0.14.0-arm64-mac.zip\n    sha512: abc==\n    size: 100\n',
        { status: 200 },
      );
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  const controller = new UpdateController({
    currentVersion: '0.13.0',
    isPackaged: true,
    platform: 'darwin',
    arch: 'arm64',
    macZipInstaller: fakeInstaller,
    fetchImpl: fakeFetch,
    initialDelayMs: 60_000,
    onStatusChange: () => undefined,
    onOpenExternal: (url) => {
      openedUrls.push(url);
    },
    onQuitForInstall: () => {
      quitCalled = true;
    },
  });

  controller.start();
  const status = await controller.checkForUpdates(true);
  assert.equal(status.phase, 'available');

  // First click fails transiently -> status becomes error, does NOT open GitHub.
  await controller.installOrOpenUpdate();
  assert.equal(controller.getStatus().phase, 'error');
  assert.deepEqual(openedUrls, []);

  // Second click retries in-place install -> succeeds and quits to swap+relaunch!
  await controller.installOrOpenUpdate();
  assert.equal(attempts, 2);
  assert.equal(quitCalled, true);
  assert.deepEqual(openedUrls, []);

  controller.dispose();
});

test('UpdateController falls back to GitHub release URL only when macOS bundle is read-only (e.g. DMG)', async () => {
  const openedUrls: string[] = [];
  const notifications: Array<{ title: string; body: string }> = [];

  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/latest-mac.yml')) {
      return new Response('Not Found', { status: 404 });
    }
    return new Response(
      JSON.stringify({
        tag_name: 'desktop-v0.2.0',
        html_url: 'https://github.com/handlemotion/eevee/releases/tag/desktop-v0.2.0',
        assets: [
          {
            name: 'Eevee-0.2.0-arm64-mac.zip',
            browser_download_url:
              'https://github.com/handlemotion/eevee/releases/download/desktop-v0.2.0/Eevee-0.2.0-arm64-mac.zip',
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const controller = new UpdateController({
    currentVersion: '0.1.0',
    isPackaged: true,
    platform: 'darwin',
    arch: 'arm64',
    execPath: '/Volumes/Eevee/Eevee.app/Contents/MacOS/Eevee',
    fetchImpl: fakeFetch,
    initialDelayMs: 60_000,
    onStatusChange: () => undefined,
    onNotify: (title, body) => notifications.push({ title, body }),
    onOpenExternal: (url) => {
      openedUrls.push(url);
    },
  });

  controller.start();
  const status = await controller.checkForUpdates(true);

  assert.equal(status.phase, 'available');
  if (status.phase === 'available') {
    assert.equal(status.version, '0.2.0');
    assert.equal(status.canAutoInstall, false);
    assert.equal(
      status.releaseUrl,
      'https://github.com/handlemotion/eevee/releases/tag/desktop-v0.2.0',
    );
  }
  assert.equal(notifications.length, 1);

  await controller.installOrOpenUpdate();
  assert.deepEqual(openedUrls, [
    'https://github.com/handlemotion/eevee/releases/tag/desktop-v0.2.0',
  ]);

  controller.dispose();
});

test('macOS bundle resolution, zip asset selection, and SHA-256 verification', () => {
  assert.equal(
    resolveMacAppBundlePath('/Applications/Eevee.app/Contents/MacOS/Eevee'),
    '/Applications/Eevee.app',
  );
  assert.equal(
    resolveMacAppBundlePath('/Users/rodrigo/Applications/Eevee.app/Contents/MacOS/Eevee'),
    '/Users/rodrigo/Applications/Eevee.app',
  );
  assert.equal(resolveMacAppBundlePath('/Volumes/Eevee/Eevee.app/Contents/MacOS/Eevee'), null);
  assert.equal(
    resolveMacAppBundlePath('/private/var/folders/xx/AppTranslocation/abc/d/Eevee.app/Contents/MacOS/Eevee'),
    null,
  );
  assert.equal(resolveMacAppBundlePath('/usr/local/bin/electron'), null);

  const assets: GitHubReleaseAsset[] = [
    {
      name: 'Eevee-0.2.0-arm64-mac.zip.blockmap',
      browser_download_url:
        'https://github.com/handlemotion/eevee/releases/download/desktop-v0.2.0/Eevee-0.2.0-arm64-mac.zip.blockmap',
    },
    {
      name: 'Eevee-0.2.0-arm64.dmg',
      browser_download_url:
        'https://github.com/handlemotion/eevee/releases/download/desktop-v0.2.0/Eevee-0.2.0-arm64.dmg',
    },
    {
      name: 'Eevee-0.2.0-arm64-mac.zip',
      browser_download_url:
        'https://github.com/handlemotion/eevee/releases/download/desktop-v0.2.0/Eevee-0.2.0-arm64-mac.zip',
      digest: `sha256:${'a'.repeat(64)}`,
    },
    {
      name: 'Eevee-0.2.0-mac.zip',
      browser_download_url:
        'https://github.com/handlemotion/eevee/releases/download/desktop-v0.2.0/Eevee-0.2.0-mac.zip',
    },
    {
      name: 'Eevee-0.2.0-arm64-mac.zip',
      browser_download_url: 'https://evil.example.com/Eevee-0.2.0-arm64-mac.zip',
    },
  ];

  assert.equal(selectMacZipAsset(assets, 'arm64')?.name, 'Eevee-0.2.0-arm64-mac.zip');
  assert.equal(selectMacZipAsset(assets, 'x64')?.name, 'Eevee-0.2.0-mac.zip');
  assert.equal(
    selectMacZipAsset(
      [
        {
          name: 'Eevee-0.2.0-arm64-mac.zip',
          browser_download_url: 'https://evil.example.com/Eevee-0.2.0-arm64-mac.zip',
        },
      ],
      'arm64',
    ),
    null,
  );

  assert.equal(verifySha256Digest('a'.repeat(64), `sha256:${'A'.repeat(64)}`), true);
  assert.equal(verifySha256Digest('a'.repeat(64), null), true);
  assert.equal(verifySha256Digest('a'.repeat(64), `sha256:${'b'.repeat(64)}`), false);
  assert.equal(verifySha256Digest('a'.repeat(64), 'md5:1234'), false);
});

test('UpdateController installs unsigned macOS updates in-app without opening GitHub', async () => {
  const fake = new FakeAutoUpdater();
  fake.nextCheckError = new Error('Could not get code signature for running application');

  const openedUrls: string[] = [];
  const phases: UpdateStatus['phase'][] = [];
  let installedAssetName: string | undefined;
  let beforeQuitCalled = false;
  let quitCalled = false;

  const fakeInstaller: MacZipInstaller = {
    canInstallInPlace: () => true,
    async downloadAndInstall({ asset, onProgress, onExtracting }) {
      installedAssetName = asset.name;
      onProgress(35);
      onProgress(100);
      onExtracting();
    },
  };

  const fakeFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        tag_name: 'desktop-v0.3.0',
        html_url: 'https://github.com/handlemotion/eevee/releases/tag/desktop-v0.3.0',
        assets: [
          {
            name: 'Eevee-0.3.0-arm64-mac.zip',
            browser_download_url:
              'https://github.com/handlemotion/eevee/releases/download/desktop-v0.3.0/Eevee-0.3.0-arm64-mac.zip',
            size: 108_000_000,
            digest: `sha256:${'f'.repeat(64)}`,
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );

  const controller = new UpdateController({
    currentVersion: '0.2.0',
    isPackaged: true,
    platform: 'darwin',
    arch: 'arm64',
    autoUpdater: fake,
    macZipInstaller: fakeInstaller,
    fetchImpl: fakeFetch,
    initialDelayMs: 60_000,
    onStatusChange: (status) => phases.push(status.phase),
    onOpenExternal: (url) => {
      openedUrls.push(url);
    },
    onBeforeQuitAndInstall: () => {
      beforeQuitCalled = true;
    },
    onQuitForInstall: () => {
      quitCalled = true;
    },
  });

  controller.start();
  const status = await controller.checkForUpdates(true);
  assert.equal(status.phase, 'available');
  if (status.phase === 'available') {
    assert.equal(status.version, '0.3.0');
    assert.equal(status.canAutoInstall, true);
  }

  await controller.installOrOpenUpdate();
  assert.equal(installedAssetName, 'Eevee-0.3.0-arm64-mac.zip');
  assert.equal(beforeQuitCalled, true);
  assert.equal(quitCalled, true);
  assert.deepEqual(openedUrls, []);
  assert.ok(phases.includes('downloading'));
  assert.ok(phases.includes('installing'));

  controller.dispose();
});

test('buildSubprocessEnv preserves Windows PATH with drive letters and semicolons intact', () => {
  const winPath = 'C:\\Program Files\\nodejs;C:\\Windows\\System32';
  const env = buildSubprocessEnv({ CUSTOM_KEY: '1' }, 'win32', { PATH: winPath });
  assert.equal(env.PATH, winPath);
  assert.equal(env.CUSTOM_KEY, '1');
});

test('Windows app icon (.ico) and dark-taskbar light tray icons are generated', () => {
  const icoPath = join(assetsDir, 'icon.ico');
  assert.equal(existsSync(icoPath), true, 'Expected assets/icon.ico for Windows builds');
  const ico = readFileSync(icoPath);
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  assert.ok(ico.readUInt16LE(4) >= 5, 'Expected multi-resolution Windows ICO');

  for (const file of [
    'trayLight.png',
    'trayLight@2x.png',
    'trayWave1Light.png',
    'trayWave4Light.png',
    'trayMutedLight.png',
  ]) {
    assert.equal(existsSync(join(assetsDir, 'tray', file)), true, `Missing Windows tray icon ${file}`);
  }
});
