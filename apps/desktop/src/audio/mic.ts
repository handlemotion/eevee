/**
 * Microphone capture with echo cancellation.
 *
 * Echo cancellation matters for two reasons: the assistant's own voice must
 * not loop back into the mic, and speaker output must not trigger a false
 * wake word or a phantom barge-in.
 */
export interface MicOptions {
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
}

export const DEFAULT_MIC_OPTIONS: MicOptions = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
};

export interface MicStream {
  stream: MediaStream;
  /** RMS level between 0 and 1, sampled at ~10 Hz. */
  onLevel(handler: (level: number) => void): () => void;
  stop(): void;
}

export async function openMicrophone(options: MicOptions = DEFAULT_MIC_OPTIONS): Promise<MicStream> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: options.echoCancellation,
      noiseSuppression: options.noiseSuppression,
      autoGainControl: options.autoGainControl,
      channelCount: 1,
    },
    video: false,
  });

  const context = new AudioContext();
  const source = context.createMediaStreamSource(stream);
  const analyser = context.createAnalyser();
  analyser.fftSize = 1024;
  source.connect(analyser);

  const buffer = new Float32Array(analyser.fftSize);
  const handlers = new Set<(level: number) => void>();
  let timer: number | undefined;

  const tick = (): void => {
    analyser.getFloatTimeDomainData(buffer);
    let sum = 0;
    for (const sample of buffer) sum += sample * sample;
    const level = Math.min(1, Math.sqrt(sum / buffer.length) * 4);
    for (const handler of handlers) handler(level);
  };

  return {
    stream,
    onLevel(handler) {
      handlers.add(handler);
      if (timer === undefined) {
        timer = window.setInterval(tick, 100);
      }
      return () => {
        handlers.delete(handler);
        if (handlers.size === 0 && timer !== undefined) {
          window.clearInterval(timer);
          timer = undefined;
        }
      };
    },
    stop() {
      if (timer !== undefined) window.clearInterval(timer);
      handlers.clear();
      for (const track of stream.getTracks()) track.stop();
      void context.close();
    },
  };
}
