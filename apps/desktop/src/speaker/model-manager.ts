import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

/**
 * Offline ONNX model manager for local speaker recognition:
 * - Silero VAD (~1.8 MB): strips room noise/silence so speaker embeddings stay accurate
 * - 3D-Speaker CAM++ VoxCeleb 16 kHz (~28 MB): fast (~15-35 ms CPU), language-agnostic
 *   512-dim speaker embedding extractor
 *
 * Note: the upstream sherpa-onnx release tag intentionally spells "recongition".
 */
export const SILERO_VAD_MODEL_URL =
  'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx';

export const SPEAKER_EMBEDDING_MODEL_URL =
  'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx';

export const SPEAKER_MODEL_FILES = {
  vad: 'silero_vad.onnx',
  embedding: '3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx',
} as const;

const MIN_VAD_BYTES = 200 * 1024; // ~1.8 MB expected; rejects 404/HTML error bodies
const MIN_EMBEDDING_BYTES = 5 * 1024 * 1024; // ~28 MB expected

export interface SpeakerModelPaths {
  dir: string;
  vad: string;
  embedding: string;
}

export interface SpeakerModelDownloadProgress {
  receivedBytes: number;
  totalBytes: number | null;
  percent: number | null;
  stage: 'vad' | 'embedding';
}

function hasValidFile(filePath: string, minBytes: number): boolean {
  if (!existsSync(filePath)) return false;
  try {
    return statSync(filePath).size >= minBytes;
  } catch {
    return false;
  }
}

export function isValidSpeakerModelDir(dir: string): boolean {
  return (
    hasValidFile(join(dir, SPEAKER_MODEL_FILES.vad), MIN_VAD_BYTES) &&
    hasValidFile(join(dir, SPEAKER_MODEL_FILES.embedding), MIN_EMBEDDING_BYTES)
  );
}

export function toSpeakerModelPaths(dir: string): SpeakerModelPaths {
  return {
    dir,
    vad: join(dir, SPEAKER_MODEL_FILES.vad),
    embedding: join(dir, SPEAKER_MODEL_FILES.embedding),
  };
}

export function findExistingSpeakerModels(options: {
  resourcesPath?: string;
  userDataDir: string;
  explicitDir?: string;
}): SpeakerModelPaths | undefined {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    options.explicitDir,
    options.resourcesPath !== undefined ? join(options.resourcesPath, 'models', 'speaker') : undefined,
    // dist/speaker -> apps/desktop/assets/models/speaker
    join(here, '..', '..', 'assets', 'models', 'speaker'),
    join(options.userDataDir, 'models', 'speaker'),
  ].filter((value): value is string => value !== undefined && value.trim() !== '');

  for (const dir of candidates) {
    if (isValidSpeakerModelDir(dir)) {
      return toSpeakerModelPaths(dir);
    }
  }
  return undefined;
}

async function downloadSingleFile(opts: {
  url: string;
  destPath: string;
  minBytes: number;
  stage: 'vad' | 'embedding';
  onProgress?: (progress: SpeakerModelDownloadProgress) => void;
}): Promise<void> {
  if (hasValidFile(opts.destPath, opts.minBytes)) {
    return;
  }

  const tmpPath = `${opts.destPath}.part`;
  rmSync(tmpPath, { force: true });

  const response = await fetch(opts.url, {
    redirect: 'follow',
    headers: { 'user-agent': 'eevee-desktop/1.0' },
  });
  if (!response.ok || response.body === null) {
    throw new Error(`Failed to download speaker ${opts.stage} model (HTTP ${response.status}).`);
  }

  const contentLengthHeader = response.headers.get('content-length');
  const totalBytes =
    contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader) ? Number(contentLengthHeader) : null;
  let receivedBytes = 0;

  const reader = response.body.getReader();
  const nodeStream = new Readable({
    async read() {
      try {
        const { done, value } = await reader.read();
        if (done) {
          this.push(null);
          return;
        }
        receivedBytes += value.byteLength;
        opts.onProgress?.({
          receivedBytes,
          totalBytes,
          percent: totalBytes !== null && totalBytes > 0 ? Math.min(100, Math.round((receivedBytes / totalBytes) * 100)) : null,
          stage: opts.stage,
        });
        this.push(Buffer.from(value));
      } catch (err) {
        this.destroy(err instanceof Error ? err : new Error(String(err)));
      }
    },
  });

  try {
    await pipeline(nodeStream, createWriteStream(tmpPath));
    if (!hasValidFile(tmpPath, opts.minBytes)) {
      throw new Error(`Downloaded speaker ${opts.stage} model was incomplete or invalid.`);
    }
    renameSync(tmpPath, opts.destPath);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
}

export async function downloadSpeakerModels(
  targetDir: string,
  onProgress?: (progress: SpeakerModelDownloadProgress) => void,
): Promise<SpeakerModelPaths> {
  if (isValidSpeakerModelDir(targetDir)) {
    return toSpeakerModelPaths(targetDir);
  }

  mkdirSync(targetDir, { recursive: true });
  const paths = toSpeakerModelPaths(targetDir);

  await downloadSingleFile({
    url: SILERO_VAD_MODEL_URL,
    destPath: paths.vad,
    minBytes: MIN_VAD_BYTES,
    stage: 'vad',
    onProgress,
  });

  await downloadSingleFile({
    url: SPEAKER_EMBEDDING_MODEL_URL,
    destPath: paths.embedding,
    minBytes: MIN_EMBEDDING_BYTES,
    stage: 'embedding',
    onProgress,
  });

  if (!isValidSpeakerModelDir(targetDir)) {
    throw new Error('Speaker recognition model verification failed after download.');
  }
  return paths;
}
