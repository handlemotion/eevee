import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Prepares a self-contained, symlink-free `.pack-stage/` directory for
 * `electron-builder`.
 *
 * Why: in a pnpm workspace, `apps/desktop/node_modules/@granola/shared` and
 * `sherpa-onnx-*` are symlinks pointing outside `apps/desktop/`, which causes
 * `electron-builder`'s ASAR packager to fail with:
 *   `<file> must be under .../apps/desktop/`
 *
 * All TypeScript/JS app code is already compiled into `dist/` (and renderer +
 * `@google/genai` are bundled into `dist/renderer/bundle.js`). The only
 * runtime node_modules dependency of the Electron main process is
 * `sherpa-onnx-node` plus its prebuilt platform binary package
 * (`sherpa-onnx-<platform>-<arch>`), which we dereference cleanly into
 * `.pack-stage/node_modules/`.
 */

const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = dirname(here);
const stageDir = join(desktopDir, '.pack-stage');
const distSrc = join(desktopDir, 'dist');
const desktopPkgPath = join(desktopDir, 'package.json');

if (!existsSync(join(distSrc, 'main.js'))) {
  throw new Error('dist/main.js not found. Run `pnpm --filter @granola/desktop build` first.');
}

const desktopPkg = JSON.parse(readFileSync(desktopPkgPath, 'utf8'));
const desktopRequire = createRequire(desktopPkgPath);

rmSync(stageDir, { recursive: true, force: true });
mkdirSync(join(stageDir, 'node_modules'), { recursive: true });

// 1. Copy compiled dist/ (skip .map and .d.ts files to keep the bundle small).
cpSync(distSrc, join(stageDir, 'dist'), {
  recursive: true,
  dereference: true,
  filter: (src) => !src.endsWith('.map') && !src.endsWith('.d.ts'),
});

// 2. Copy sherpa-onnx-node and any installed sherpa-onnx-<platform>-<arch>
//    native addon packages as real dereferenced directories.
const sherpaPkgJsonPath = realpathSync(desktopRequire.resolve('sherpa-onnx-node/package.json'));
const sherpaPkgDir = dirname(sherpaPkgJsonPath);
const sherpaPkg = JSON.parse(readFileSync(sherpaPkgJsonPath, 'utf8'));

cpSync(sherpaPkgDir, join(stageDir, 'node_modules', 'sherpa-onnx-node'), {
  recursive: true,
  dereference: true,
});

const sherpaRequire = createRequire(sherpaPkgJsonPath);
const optionalDeps = Object.keys(sherpaPkg.optionalDependencies ?? {});
const stagedPlatforms = [];

for (const pkgName of optionalDeps) {
  let pkgJsonPath;
  try {
    pkgJsonPath = realpathSync(sherpaRequire.resolve(`${pkgName}/package.json`));
  } catch {
    // Platform package for another OS/arch not installed on this host.
    continue;
  }
  const pkgDir = dirname(pkgJsonPath);
  cpSync(pkgDir, join(stageDir, 'node_modules', pkgName), {
    recursive: true,
    dereference: true,
  });
  stagedPlatforms.push(pkgName);
}

if (stagedPlatforms.length === 0) {
  throw new Error(
    'No sherpa-onnx platform binary package (e.g. sherpa-onnx-darwin-arm64) was found. ' +
      'Re-run `pnpm install` on the target OS/arch.',
  );
}

const stagedDeps = {
  'sherpa-onnx-node': sherpaPkg.version,
};
for (const pkgName of stagedPlatforms) {
  stagedDeps[pkgName] = sherpaPkg.optionalDependencies?.[pkgName] ?? sherpaPkg.version;
}

// 3. Write a clean, minimal package.json with no workspace:* symlinks.
const stagedPkg = {
  name: 'granola',
  productName: 'Granola',
  version: desktopPkg.version ?? '0.1.0',
  description: desktopPkg.description ?? 'Granola desktop voice assistant',
  type: 'module',
  main: 'dist/main.js',
  author: 'Granola Contributors',
  license: 'MIT',
  dependencies: stagedDeps,
};
writeFileSync(join(stageDir, 'package.json'), `${JSON.stringify(stagedPkg, null, 2)}\n`, 'utf8');

// 4. Verify zero symlinks exist anywhere under .pack-stage/.
function assertNoSymlinks(dir) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) {
      throw new Error(`Unexpected symlink in staging dir: ${full}`);
    }
    if (stat.isDirectory()) {
      assertNoSymlinks(full);
    }
  }
}
assertNoSymlinks(stageDir);

console.log(
  `[stage-package] Staged Granola app in ${stageDir} (sherpa-onnx-node + ${stagedPlatforms.join(', ')})`,
);
