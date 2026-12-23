/** Writes the iOS app icon and splash ball from the same renderer the desktop app uses. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderEeveeAppIcon } from '../../desktop/scripts/generate-icons.mjs';

const out = join(dirname(dirname(fileURLToPath(import.meta.url))), 'assets', 'images');
mkdirSync(out, { recursive: true });

for (const theme of ['light', 'dark']) {
  writeFileSync(join(out, `icon-${theme}.png`), renderEeveeAppIcon(1024, theme, { fullBleed: true }));
  writeFileSync(
    join(out, `splash-${theme}.png`),
    renderEeveeAppIcon(512, theme, { fullBleed: true, transparent: true }),
  );
}
console.log(`[generate-icons] Wrote iOS icons and splash images to ${out}`);
