/**
 * Local wake word via openWakeWord.
 *
 * The model runs on CPU, on this machine, and costs nothing per hour. That is
 * the whole point: gemini-live-duplex-1 bills from connect to disconnect, even
 * in silence, so the live session must only open after a local trigger.
 *
 * The loader below is a stub on purpose. It defines the contract (model path
 * from config, 16 kHz mono frames, a score threshold) and leaves the ONNX
 * session wiring as a TODO.
 *
 * TODO(wakeword): implement load() with onnxruntime-node (or onnxruntime-web in
 * the renderer) against the openWakeWord melspectrogram + embedding + classifier
 * pipeline. A custom wake phrase is trainable in under an hour.
 */

export interface WakeWordOptions {
  /** Path to the .onnx classifier model. Comes from GRANOLA_WAKE_MODEL_PATH. */
  modelPath: string;
  /** Detection threshold between 0 and 1. Default 0.5. */
  threshold?: number;
  /** openWakeWord expects 80 ms frames: 1280 samples at 16 kHz. */
  frameSamples?: number;
  onDetected: () => void;
  onError?: (error: Error) => void;
}

export type WakeWordStatus = 'unloaded' | 'ready' | 'unavailable';

export class OpenWakeWordDetector {
  readonly frameSamples: number;
  readonly threshold: number;
  private status: WakeWordStatus = 'unloaded';
  private stream: MediaStream | undefined;
  private context: AudioContext | undefined;
  private node: AudioWorkletNode | undefined;

  constructor(private readonly options: WakeWordOptions) {
    this.threshold = options.threshold ?? 0.5;
    this.frameSamples = options.frameSamples ?? 1280;
  }

  get state(): WakeWordStatus {
    return this.status;
  }

  /**
   * Loads the ONNX model.
   *
   * Returns false when the runtime or model is missing, which leaves the app
   * in push-to-talk mode instead of crashing. That is the honest failure: a
   * wake word that silently never fires is worse than one that says why.
   */
  async load(): Promise<boolean> {
    try {
      // TODO(wakeword): replace this stub with a real ONNX session.
      // const ort = await import('onnxruntime-node');
      // this.session = await ort.InferenceSession.create(this.options.modelPath);
      const response = await fetch(this.options.modelPath).catch(() => undefined);
      if (response === undefined || !response.ok) {
        this.status = 'unavailable';
        console.warn(
          `[wakeword] model not reachable at ${this.options.modelPath}. ` +
            'Set GRANOLA_WAKE_MODEL_PATH to a local openWakeWord .onnx file. ' +
            'Until then the app runs in push-to-talk mode.',
        );
        return false;
      }
      this.status = 'unavailable';
      console.warn(
        '[wakeword] model file found, but the ONNX inference path is not implemented yet. ' +
          'See the TODO in apps/desktop/src/audio/wakeword.ts.',
      );
      return false;
    } catch (error) {
      this.status = 'unavailable';
      const reason = error instanceof Error ? error.message : String(error);
      this.options.onError?.(new Error(`Wake word unavailable: ${reason}`));
      return false;
    }
  }

  /**
   * Starts scoring frames from the mic stream.
   *
   * TODO(wakeword): feed `frameSamples`-sized Float32 frames through the
   * melspectrogram and embedding models, then the classifier, and call
   * `options.onDetected()` when a score clears the threshold.
   */
  async start(stream: MediaStream): Promise<boolean> {
    this.stream = stream;
    if (this.status !== 'ready') return false;
    this.context = new AudioContext({ sampleRate: 16_000 });
    const source = this.context.createMediaStreamSource(stream);
    this.node = new AudioWorkletNode(this.context, 'wakeword-frame-processor');
    source.connect(this.node);
    return true;
  }

  stop(): void {
    this.node?.disconnect();
    this.node = undefined;
    void this.context?.close();
    this.context = undefined;
    this.stream = undefined;
  }

  /** Dev-only: fire a detection without a model, for testing the session path. */
  simulateDetection(): void {
    this.options.onDetected();
  }
}
