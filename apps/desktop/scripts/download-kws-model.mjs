import { copyFileSync, createWriteStream, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = dirname(here);
const targetDir = process.argv[2] ? process.argv[2] : join(desktopRoot, 'assets', 'models', 'kws');

const MODEL_ARCHIVE_URL =
  'https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01.tar.bz2';

const REQUIRED_FILES = [
  'encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx',
  'decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx',
  'joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx',
  'tokens.txt',
  'bpe.model',
];

const DEFAULT_KEYWORDS = [
  '▁HE Y ▁E E VE E @Hey_Eevee',
  '▁HE Y ▁E VI E @Hey_Eevee',
  '▁HE Y ▁E V Y @Hey_Eevee',
  '▁HE Y ▁I V Y @Hey_Eevee',
  '▁HE Y ▁ V @Hey_Eevee',
  '▁O Y E ▁E E VE E @Oye_Eevee',
  '▁O Y E ▁E VI E @Oye_Eevee',
  '▁O Y E ▁I V Y @Oye_Eevee',
  '▁O Y E ▁ V @Oye_Eevee',
  '▁O Y E ▁BE @Oye_Eevee',
  '▁O Y E ▁B I @Oye_Eevee',
  '▁O Y E VI E @Oye_Eevee',
  '▁O Y E B E @Oye_Eevee',
  '▁O Y E B I @Oye_Eevee',
  '▁O ▁ Y E ▁ V @Oye_Eevee',
  '▁O ▁ Y E ▁BE @Oye_Eevee',
  '▁O ▁ Y E ▁B I @Oye_Eevee',
  '▁OH ▁ Y E ▁E VI E @Oye_Eevee',
  '▁OH ▁YEAH ▁E VI E @Oye_Eevee',
  '▁OH ▁YEAH ▁I V Y @Oye_Eevee',
  '▁OH ▁YEAH ▁ V @Oye_Eevee',
  '▁OH ▁YEAH ▁BE @Oye_Eevee',
  '▁OH ▁YEAH ▁B I @Oye_Eevee',
].join('\n') + '\n';

function hasAllFiles(dir) {
  return REQUIRED_FILES.every((name) => existsSync(join(dir, name)));
}

async function main() {
  mkdirSync(targetDir, { recursive: true });
  const keywordsPath = join(targetDir, 'eevee_keywords.txt');

  if (hasAllFiles(targetDir)) {
    if (!existsSync(keywordsPath)) {
      writeFileSync(keywordsPath, DEFAULT_KEYWORDS, 'utf8');
    }
    console.log(`[download-kws-model] KWS model already present at ${targetDir}`);
    return;
  }

  console.log(`[download-kws-model] Downloading sherpa-onnx GigaSpeech 3.3M KWS model...`);
  const tmpArchive = join(targetDir, '.kws-model.tar.bz2');
  const tmpExtract = join(targetDir, '.extract-tmp');

  try {
    const response = await fetch(MODEL_ARCHIVE_URL, { redirect: 'follow' });
    if (!response.ok || response.body === null) {
      throw new Error(`Failed to download KWS model (${response.status} ${response.statusText})`);
    }
    await pipeline(Readable.fromWeb(response.body), createWriteStream(tmpArchive));

    mkdirSync(tmpExtract, { recursive: true });
    // Pass relative paths with cwd=targetDir so GNU tar on Windows doesn't
    // misinterpret drive letters like `D:\...` as remote hostnames.
    execFileSync('tar', ['-xjf', '.kws-model.tar.bz2', '-C', '.extract-tmp', '--strip-components=1'], {
      cwd: targetDir,
      stdio: 'inherit',
    });

    for (const file of REQUIRED_FILES) {
      const src = join(tmpExtract, file);
      const dest = join(targetDir, file);
      if (!existsSync(src)) {
        throw new Error(`Expected model file missing from archive: ${file}`);
      }
      try {
        renameSync(src, dest);
      } catch {
        copyFileSync(src, dest);
        rmSync(src, { force: true });
      }
    }

    writeFileSync(keywordsPath, DEFAULT_KEYWORDS, 'utf8');
    console.log(`[download-kws-model] Installed compact int8 KWS model (~5.5 MB) to ${targetDir}`);
  } finally {
    rmSync(tmpArchive, { force: true });
    rmSync(tmpExtract, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error('[download-kws-model] Error:', error instanceof Error ? error.message : String(error));
  process.exit(1);
});
