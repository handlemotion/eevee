import { copyFileSync, createWriteStream, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

export const KWS_MODEL_ARCHIVE_URL =
  'https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01.tar.bz2';

export const KWS_FILES = {
  encoder: 'encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx',
  decoder: 'decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx',
  joiner: 'joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx',
  tokens: 'tokens.txt',
  bpeModel: 'bpe.model',
} as const;

export const DEFAULT_EEVEE_KEYWORDS = [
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

/** @deprecated Use DEFAULT_EEVEE_KEYWORDS. */
export const DEFAULT_GRANOLA_KEYWORDS = DEFAULT_EEVEE_KEYWORDS;

export interface KwsModelPaths {
  dir: string;
  encoder: string;
  decoder: string;
  joiner: string;
  tokens: string;
  bpeModel: string;
}

export function isValidKwsModelDir(dir: string): boolean {
  return Object.values(KWS_FILES).every((file) => existsSync(join(dir, file)));
}

export function toModelPaths(dir: string): KwsModelPaths {
  return {
    dir,
    encoder: join(dir, KWS_FILES.encoder),
    decoder: join(dir, KWS_FILES.decoder),
    joiner: join(dir, KWS_FILES.joiner),
    tokens: join(dir, KWS_FILES.tokens),
    bpeModel: join(dir, KWS_FILES.bpeModel),
  };
}

/**
 * Searches packaged app resources, local dev assets, and userData cache for
 * the offline sherpa-onnx KWS model.
 */
export function findExistingKwsModel(options: {
  resourcesPath?: string;
  userDataDir: string;
  explicitDir?: string;
}): KwsModelPaths | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    options.explicitDir,
    options.resourcesPath !== undefined ? join(options.resourcesPath, 'models', 'kws') : undefined,
    // dist/wakeword -> apps/desktop/assets/models/kws
    join(here, '..', '..', 'assets', 'models', 'kws'),
    join(options.userDataDir, 'models', 'kws'),
  ].filter((value): value is string => value !== undefined && value.trim() !== '');

  for (const dir of candidates) {
    if (isValidKwsModelDir(dir)) {
      return toModelPaths(dir);
    }
  }
  return undefined;
}

export interface DownloadProgress {
  receivedBytes: number;
  totalBytes: number | null;
  percent: number | null;
}

/**
 * Downloads the compact int8 GigaSpeech KWS model (~5.5 MB kept on disk) into
 * `targetDir` when it was not pre-bundled in the app resources.
 */
export async function downloadKwsModel(
  targetDir: string,
  onProgress?: (progress: DownloadProgress) => void,
): Promise<KwsModelPaths> {
  if (isValidKwsModelDir(targetDir)) {
    return toModelPaths(targetDir);
  }

  mkdirSync(targetDir, { recursive: true });
  const tmpArchive = join(targetDir, '.kws-model.tar.bz2');
  const tmpExtract = join(targetDir, '.extract-tmp');

  try {
    const response = await fetch(KWS_MODEL_ARCHIVE_URL, { redirect: 'follow' });
    if (!response.ok || response.body === null) {
      throw new Error(`Could not download wake-word model (${response.status})`);
    }
    const contentLength = response.headers.get('content-length');
    const totalBytes = contentLength !== null ? Number.parseInt(contentLength, 10) : null;
    let receivedBytes = 0;

    const webStream = response.body;
    const nodeStream = Readable.fromWeb(webStream as Parameters<typeof Readable.fromWeb>[0]);
    nodeStream.on('data', (chunk: Buffer) => {
      receivedBytes += chunk.length;
      const percent =
        totalBytes !== null && totalBytes > 0 ? Math.min(100, Math.round((receivedBytes / totalBytes) * 100)) : null;
      onProgress?.({ receivedBytes, totalBytes, percent });
    });

    await pipeline(nodeStream, createWriteStream(tmpArchive));

    mkdirSync(tmpExtract, { recursive: true });
    // Pass relative paths with cwd=targetDir so GNU tar on Windows doesn't
    // misinterpret drive letters like `C:\...` as remote hostnames.
    await execFileAsync('tar', ['-xjf', '.kws-model.tar.bz2', '-C', '.extract-tmp', '--strip-components=1'], {
      cwd: targetDir,
    });

    for (const file of Object.values(KWS_FILES)) {
      const src = join(tmpExtract, file);
      const dest = join(targetDir, file);
      if (!existsSync(src)) {
        throw new Error(`Downloaded archive missing ${file}`);
      }
      try {
        renameSync(src, dest);
      } catch {
        copyFileSync(src, dest);
        rmSync(src, { force: true });
      }
    }

    const keywordsPath = join(targetDir, 'eevee_keywords.txt');
    if (!existsSync(keywordsPath)) {
      writeFileSync(keywordsPath, DEFAULT_EEVEE_KEYWORDS, 'utf8');
    }

    return toModelPaths(targetDir);
  } finally {
    rmSync(tmpArchive, { force: true });
    rmSync(tmpExtract, { recursive: true, force: true });
  }
}
