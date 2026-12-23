import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { SpeakerModelPaths } from './model-manager.js';
import type { ClipEmbeddingFailure, ClipEmbeddingResult } from './onnx-engine.js';

/**
 * Main-process client for the dedicated speaker ONNX worker thread.
 * Uses transferable ArrayBuffers for zero-copy PCM handoff so live voice calls
 * experience 0 ms main-thread event-loop blocking.
 */
export class SpeakerWorkerClient {
  private worker: Worker | undefined;
  private ready = false;
  private reqSeq = 0;
  private readonly pending = new Map<number, (payload: unknown) => void>();

  constructor(
    private readonly onEmbedding: (payload: { embedding: number[]; voicedMs: number; at: number }) => void,
  ) {}

  get isReady(): boolean {
    return this.ready;
  }

  async init(modelPaths: SpeakerModelPaths): Promise<void> {
    const here = dirname(fileURLToPath(import.meta.url));
    const workerPath = join(here, 'worker.js');
    if (!existsSync(workerPath)) {
      throw new Error(`Speaker worker script not found at ${workerPath}`);
    }

    this.dispose();
    const worker = new Worker(workerPath);
    this.worker = worker;

    worker.on('message', (msg: Record<string, unknown>) => {
      const type = msg?.type;
      if (type === 'embedding' && Array.isArray(msg.embedding)) {
        this.onEmbedding({
          embedding: msg.embedding as number[],
          voicedMs: typeof msg.voicedMs === 'number' ? msg.voicedMs : 0,
          at: typeof msg.at === 'number' ? msg.at : Date.now(),
        });
        return;
      }
      if ((type === 'init-result' || type === 'extract-result') && typeof msg.reqId === 'number') {
        const resolver = this.pending.get(msg.reqId);
        if (resolver) {
          this.pending.delete(msg.reqId);
          resolver(msg);
        }
      }
    });

    worker.on('error', () => {
      this.ready = false;
    });

    worker.on('exit', () => {
      this.ready = false;
      for (const [, resolve] of this.pending) {
        resolve({ ok: false, error: 'Speaker worker exited.' });
      }
      this.pending.clear();
    });

    const reqId = ++this.reqSeq;
    const res = (await new Promise<unknown>((resolve) => {
      this.pending.set(reqId, resolve);
      worker.postMessage({ type: 'init', reqId, modelPaths });
    })) as { ok?: boolean; error?: string };

    if (!res?.ok) {
      this.dispose();
      throw new Error(res?.error || 'Could not initialize speaker ONNX worker.');
    }
    this.ready = true;
  }

  resetVad(): void {
    if (!this.worker || !this.ready) return;
    this.worker.postMessage({ type: 'reset-vad' });
  }

  processFrame(samples: Float32Array, now = Date.now()): void {
    if (!this.worker || !this.ready || samples.length === 0) return;
    const copy = new Float32Array(samples);
    this.worker.postMessage({ type: 'frame', samples: copy, now }, [copy.buffer]);
  }

  async extractFromClip(
    samples: Float32Array,
    opts?: { minVoicedMs?: number },
  ): Promise<ClipEmbeddingResult | ClipEmbeddingFailure> {
    if (!this.worker || !this.ready) {
      return { ok: false, voicedMs: 0, error: 'Speaker model is not ready yet.' };
    }
    const reqId = ++this.reqSeq;
    const copy = new Float32Array(samples);
    const res = (await new Promise<unknown>((resolve) => {
      this.pending.set(reqId, resolve);
      this.worker!.postMessage(
        {
          type: 'extract-clip',
          reqId,
          samples: copy,
          ...(opts?.minVoicedMs !== undefined ? { minVoicedMs: opts.minVoicedMs } : {}),
        },
        [copy.buffer],
      );
    })) as { result?: ClipEmbeddingResult | ClipEmbeddingFailure };

    return (
      res?.result ?? {
        ok: false,
        voicedMs: 0,
        error: 'Speaker worker returned no result.',
      }
    );
  }

  dispose(): void {
    this.ready = false;
    const w = this.worker;
    this.worker = undefined;
    if (w) {
      try {
        w.postMessage({ type: 'dispose' });
      } catch {
        // ignore
      }
      void w.terminate().catch(() => undefined);
    }
    for (const [, resolve] of this.pending) {
      resolve({ ok: false, error: 'Speaker worker disposed.' });
    }
    this.pending.clear();
  }
}
