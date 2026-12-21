import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

/**
 * Cross-platform renderer + preload bundler for Granola Desktop.
 * Uses esbuild's JS API and Node fs so builds work identically on macOS,
 * Windows (cmd/PowerShell), and Linux without Unix shell tools (`mkdir -p`, `cp`).
 */
const here = dirname(fileURLToPath(import.meta.url));
const desktopDir = dirname(here);
const distDir = join(desktopDir, 'dist');
const rendererOutDir = join(distDir, 'renderer');
const chimesOutDir = join(rendererOutDir, 'chimes');

async function main() {
  mkdirSync(chimesOutDir, { recursive: true });

  await Promise.all([
    build({
      entryPoints: [join(desktopDir, 'src', 'renderer', 'main.ts')],
      bundle: true,
      platform: 'browser',
      format: 'iife',
      target: 'chrome120',
      outfile: join(rendererOutDir, 'bundle.js'),
    }),
    build({
      entryPoints: [join(desktopDir, 'src', 'renderer', 'orb.ts')],
      bundle: true,
      platform: 'browser',
      format: 'iife',
      target: 'chrome120',
      outfile: join(rendererOutDir, 'orb-bundle.js'),
    }),
    build({
      entryPoints: [join(desktopDir, 'src', 'renderer', 'call-button.ts')],
      bundle: true,
      platform: 'browser',
      format: 'iife',
      target: 'chrome120',
      outfile: join(rendererOutDir, 'call-button-bundle.js'),
    }),
    build({
      entryPoints: [join(desktopDir, 'src', 'preload.ts')],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      external: ['electron'],
      outfile: join(distDir, 'preload.cjs'),
    }),
  ]);

  const staticFiles = ['index.html', 'styles.css', 'orb.html', 'orb.css', 'call-button.html', 'call-button.css'];
  for (const file of staticFiles) {
    copyFileSync(join(desktopDir, 'src', 'renderer', file), join(rendererOutDir, file));
  }

  const chimesSrcDir = join(desktopDir, 'assets', 'chimes');
  if (existsSync(chimesSrcDir)) {
    for (const entry of readdirSync(chimesSrcDir)) {
      if (entry.endsWith('.wav')) {
        copyFileSync(join(chimesSrcDir, entry), join(chimesOutDir, entry));
      }
    }
  }
}

main().catch((error) => {
  console.error('[build-renderer] Failed:', error);
  process.exit(1);
});
