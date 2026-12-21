import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Prepares a self-contained, symlink-free `.pack-stage/` directory for
 * `electron-builder`.
 *
 * Why: in a pnpm workspace, `apps/desktop/node_modules/*` are symlinks pointing
 * outside `apps/desktop/`, which causes `electron-builder`'s ASAR packager to
 * fail with:
 *   `<file> must be under .../apps/desktop/`
 *
 * All TypeScript/JS app code is compiled into `dist/` (and renderer +
 * `@google/genai` are bundled into `dist/renderer/bundle.js`). The runtime
 * `node_modules` dependencies of the Electron main process are:
 *   - `@eevee/shared` (workspace package imported at runtime by config, secrets, etc.)
 *   - `sherpa-onnx-node` (+ its installed `sherpa-onnx-<platform>-<arch>` binary)
 *   - `electron-updater` (+ its transitive runtime dependencies)
 *
 * We dereference those packages and their transitive dependency trees cleanly
 * into `.pack-stage/node_modules/` with zero symlinks.
 */

const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = dirname(here);
const stageDir = join(desktopDir, '.pack-stage');
const distSrc = join(desktopDir, 'dist');
const desktopPkgPath = join(desktopDir, 'package.json');

if (!existsSync(join(distSrc, 'main.js'))) {
  throw new Error('dist/main.js not found. Run `pnpm --filter @eevee/desktop build` first.');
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

/**
 * Resolves a package's real `package.json` path even if its `exports` map does
 * not explicitly export `./package.json`.
 */
function resolvePackageJson(req, pkgName) {
  try {
    return realpathSync(req.resolve(`${pkgName}/package.json`));
  } catch {
    const entry = realpathSync(req.resolve(pkgName));
    let dir = dirname(entry);
    while (true) {
      const candidate = join(dir, 'package.json');
      if (existsSync(candidate)) {
        try {
          const parsed = JSON.parse(readFileSync(candidate, 'utf8'));
          if (parsed.name === pkgName) return candidate;
        } catch {
          // Keep walking up.
        }
      }
      const parent = dirname(dir);
      if (parent === dir) {
        throw new Error(`Could not locate package.json for ${pkgName}`);
      }
      dir = parent;
    }
  }
}

const stagedVersions = new Map();
const stagedSherpaPlatforms = [];

function stagePackageTree(pkgName, parentRequire, optional = false) {
  if (stagedVersions.has(pkgName)) return;

  let pkgJsonPath;
  try {
    pkgJsonPath = resolvePackageJson(parentRequire, pkgName);
  } catch (error) {
    if (optional) return;
    throw error;
  }

  const pkgDir = dirname(pkgJsonPath);
  const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
  const targetDir = join(stageDir, 'node_modules', ...pkgName.split('/'));
  mkdirSync(dirname(targetDir), { recursive: true });

  // Copy package contents while skipping nested node_modules so pnpm symlinks
  // do not leak in; dependencies are hoisted cleanly by the recursion below.
  const nestedNodeModules = `${pkgDir}${sep}node_modules`;
  cpSync(pkgDir, targetDir, {
    recursive: true,
    dereference: true,
    filter: (src) => src !== nestedNodeModules && !src.startsWith(`${nestedNodeModules}${sep}`),
  });

  stagedVersions.set(pkgName, pkg.version ?? '*');
  if (pkgName.startsWith('sherpa-onnx-') && pkgName !== 'sherpa-onnx-node') {
    stagedSherpaPlatforms.push(pkgName);
  }

  const pkgRequire = createRequire(pkgJsonPath);
  for (const dep of Object.keys(pkg.dependencies ?? {})) {
    stagePackageTree(dep, pkgRequire, false);
  }
  for (const optDep of Object.keys(pkg.optionalDependencies ?? {})) {
    stagePackageTree(optDep, pkgRequire, true);
  }
}

// 2. Stage runtime main-process dependencies.
stagePackageTree('@eevee/shared', desktopRequire, false);
stagePackageTree('sherpa-onnx-node', desktopRequire, false);
stagePackageTree('electron-updater', desktopRequire, false);
stagePackageTree('electron-liquid-glass', desktopRequire, true);

if (stagedSherpaPlatforms.length === 0) {
  throw new Error(
    'No sherpa-onnx platform binary package (e.g. sherpa-onnx-darwin-arm64 or sherpa-onnx-win-x64) was found. ' +
      'Re-run `pnpm install` on the target OS/arch.',
  );
}

const stagedDeps = {};
for (const [name, version] of stagedVersions.entries()) {
  stagedDeps[name] = version;
}

// 3. Write a clean, minimal package.json with no workspace:* symlinks.
const stagedPkg = {
  name: 'eevee',
  productName: 'Eevee',
  version: desktopPkg.version ?? '0.1.0',
  description: desktopPkg.description ?? 'Eevee desktop voice assistant',
  type: 'module',
  main: 'dist/main.js',
  author: 'Eevee Contributors',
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

// 5. Verify every bare-specifier import in staged main-process JS resolves inside .pack-stage/.
const stageRequire = createRequire(join(stageDir, 'package.json'));
const BROWSER_ONLY_DIRS = new Set(['renderer', 'session']);
const IMPORT_SPECIFIER_RE = /\bfrom\s+['"]([^'"]+)['"]|\bimport\s+['"]([^'"]+)['"]/g;

function assertMainImportsResolvable(dir, isRoot = false) {
  for (const entry of readdirSync(dir)) {
    if (isRoot && BROWSER_ONLY_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    const stat = lstatSync(full);
    if (stat.isDirectory()) {
      assertMainImportsResolvable(full, false);
      continue;
    }
    if (!entry.endsWith('.js')) continue;
    const src = readFileSync(full, 'utf8');
    for (const match of src.matchAll(IMPORT_SPECIFIER_RE)) {
      const spec = match[1] ?? match[2];
      if (
        !spec ||
        spec.startsWith('.') ||
        spec.startsWith('/') ||
        spec.startsWith('node:') ||
        spec === 'electron'
      ) {
        continue;
      }
      let resolved;
      try {
        resolved = realpathSync(stageRequire.resolve(spec));
      } catch (err) {
        throw new Error(
          `Staged file ${full} imports "${spec}", which cannot be resolved in ${stageDir}: ${err.message}`,
        );
      }
      if (!resolved.startsWith(`${stageDir}${sep}`)) {
        throw new Error(
          `Staged file ${full} imports "${spec}", which resolved outside ${stageDir} (${resolved})`,
        );
      }
    }
  }
}
assertMainImportsResolvable(join(stageDir, 'dist'), true);

console.log(
  `[stage-package] Staged Eevee app in ${stageDir} (${stagedVersions.size} packages, sherpa: ${stagedSherpaPlatforms.join(', ')})`,
);
