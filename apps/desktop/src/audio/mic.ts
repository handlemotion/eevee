/**
 * Microphone capture with WebRTC Acoustic Echo Cancellation (AEC), live RMS
 * level metering, and a 16 kHz mono PCM tap for the local "Hey Granola"
 * keyword spotter.
 *
 * Echo cancellation matters for two reasons: the assistant's own voice must
 * not loop back into the mic, and speaker output must not trigger a false
 * wake word or a phantom barge-in.
 */
export interface MicOptions {
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
  /**
   * When true (default), prefer the built-in Mac microphone over Bluetooth
   * headset mics (e.g. AirPods HFP) so wake-word audio stays clean 48 kHz and
   * AirPods playback isn't forced into low-bandwidth SCO mode.
   */
  preferBuiltInOverBluetooth?: boolean;
}

export const DEFAULT_MIC_OPTIONS: MicOptions = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  preferBuiltInOverBluetooth: true,
};

export interface AudioInputDeviceInfo {
  kind: string;
  deviceId: string;
  label: string;
  groupId?: string;
}

const BLUETOOTH_INPUT_RE = /\b(airpods|bluetooth|hands[- ]?free|headset|hfp|sco|buds|beats)\b/i;
const VIRTUAL_OR_CONTINUITY_INPUT_RE = /\b(virtual|teams|zoom|blackhole|loopback|obs|iphone|ipad|continuity)\b/i;
const BUILTIN_MAC_INPUT_RE = /\b(macbook|built[- ]?in|internal|studio display|imac)\b/i;

/**
 * Creates a Web Audio `AudioContext` that never opens an OS audio output
 * stream (`sinkId: { type: 'none' }` in Chromium 110+ / Electron).
 *
 * Without `sinkId: { type: 'none' }`, a running `AudioContext` on macOS holds
 * a live CoreAudio output unit on the system default output device even when
 * routed to a zero-gain node, which triggers Apple's AirPods Auto-Switch to
 * steal AirPods away from the user's iPhone.
 */
export function createSilentAudioContext(options: AudioContextOptions = {}): AudioContext {
  const silentOptions = { ...options, sinkId: { type: 'none' } } as AudioContextOptions;
  try {
    return new AudioContext(silentOptions);
  } catch {
    return new AudioContext(options);
  }
}

function stripDefaultPrefix(label: string): string {
  return label.replace(/^(?:default|communications)\s*-\s*/i, '').trim().toLowerCase();
}

/**
 * Picks the cleanest physical microphone `deviceId` for wake-word / voice capture.
 *
 * Always prefers an explicit physical `deviceId` over the virtual `'default'`
 * device so macOS cannot silently reroute an already-open capture stream onto
 * Bluetooth AirPods (HFP/SCO) or an iPhone Continuity Microphone when they
 * connect nearby.
 *
 * Priority:
 * 1. If the OS default is already a clean non-Bluetooth, non-virtual/Continuity
 *    physical mic (e.g. MacBook Pro Microphone or USB mic), return its exact
 *    physical `deviceId` (never `'default'`).
 * 2. Otherwise (OS default is AirPods/Bluetooth or iPhone Continuity/virtual),
 *    prefer the built-in Mac microphone, then any other clean physical mic.
 */
export function selectPreferredMicDeviceId(devices: ReadonlyArray<AudioInputDeviceInfo>): string | undefined {
  const inputs = devices.filter((d) => d.kind === 'audioinput' && d.deviceId !== '');
  if (inputs.length === 0) return undefined;

  const isCleanPhysical = (d: AudioInputDeviceInfo): boolean =>
    d.deviceId !== 'default' &&
    d.deviceId !== 'communications' &&
    !BLUETOOTH_INPUT_RE.test(d.label) &&
    !VIRTUAL_OR_CONTINUITY_INPUT_RE.test(d.label);

  const cleanPhysical = inputs.filter(isCleanPhysical);
  if (cleanPhysical.length === 0) return undefined;

  const defaultInput = inputs.find((d) => d.deviceId === 'default');
  if (
    defaultInput !== undefined &&
    defaultInput.label !== '' &&
    !BLUETOOTH_INPUT_RE.test(defaultInput.label) &&
    !VIRTUAL_OR_CONTINUITY_INPUT_RE.test(defaultInput.label)
  ) {
    // Pin to the exact physical device backing the clean OS default so future
    // Bluetooth/AirPods connections cannot hijack the virtual 'default' stream.
    const defaultNorm = stripDefaultPrefix(defaultInput.label);
    const matchedPhysical =
      (defaultInput.groupId
        ? cleanPhysical.find((d) => d.groupId !== undefined && d.groupId === defaultInput.groupId)
        : undefined) ?? cleanPhysical.find((d) => stripDefaultPrefix(d.label) === defaultNorm);
    if (matchedPhysical !== undefined) {
      return matchedPhysical.deviceId;
    }
    return undefined;
  }

  const builtIn = cleanPhysical.find((d) => BUILTIN_MAC_INPUT_RE.test(d.label));
  return builtIn?.deviceId ?? cleanPhysical[0]?.deviceId;
}

export interface MicStream {
  stream: MediaStream;
  /** Label of the active audio input track when opened (e.g. "Default - AirPods (Bluetooth)"). */
  readonly inputLabel: string;
  /** Group ID of the active audio input track when opened, if available. */
  readonly inputGroupId: string | undefined;
  /** True while the underlying MediaStream still has a live audio track and stop() has not been called. */
  isAlive(): boolean;
  /** Timestamp (Date.now()) of the most recent 16 kHz PCM frame emitted by the worklet, or 0 if none yet. */
  lastPcmAt(): number;
  /** Subscribe to unexpected track termination (e.g. Bluetooth disconnect or audio route teardown). */
  onEnded(handler: () => void): () => void;
  /** RMS level between 0 and 1, sampled at ~15 Hz. */
  onLevel(handler: (level: number) => void): () => void;
  /**
   * Streams 16 kHz mono Float32 PCM chunks (~160 ms / 2560 samples) for local
   * wake-word spotting. Automatically tears down the capture graph when all
   * subscribers unsubscribe.
   */
  onPcm16k(handler: (samples: Float32Array) => void): () => void;
  stop(): void;
}

const TARGET_SAMPLE_RATE = 16_000;
const PCM_FRAME_SAMPLES = 2560; // 160 ms at 16 kHz (matches Zipformer 320 ms chunk stride with 2x fewer wakeups)

const WORKLET_SOURCE = `
class Pcm16kResamplerProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = options.processorOptions || {};
    this.targetRate = opts.targetRate || 16000;
    this.frameSize = opts.frameSize || 2560;
    this.ratio = sampleRate / this.targetRate;
    this.isNativeRate = Math.abs(this.ratio - 1) < 0.001;
    this.srcOffset = 0;
    this.out = new Float32Array(this.frameSize);
    this.outPos = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const channel = input[0];
    const len = channel.length;

    if (this.isNativeRate) {
      let readPos = 0;
      while (readPos < len) {
        const take = Math.min(len - readPos, this.frameSize - this.outPos);
        this.out.set(channel.subarray(readPos, readPos + take), this.outPos);
        this.outPos += take;
        readPos += take;
        if (this.outPos >= this.frameSize) {
          const copy = new Float32Array(this.out);
          this.port.postMessage(copy, [copy.buffer]);
          this.outPos = 0;
        }
      }
      return true;
    }

    while (this.srcOffset < len) {
      let sample;
      if (this.ratio > 1.05) {
        // Simple boxcar anti-aliasing low-pass across the decimation window so
        // >8 kHz hiss/fricatives don't fold back into the 16 kHz speech band.
        const start = Math.floor(this.srcOffset);
        const end = Math.min(len, Math.ceil(this.srcOffset + this.ratio));
        let sum = 0;
        let count = 0;
        for (let i = start; i < end; i++) {
          sum += channel[i];
          count++;
        }
        sample = count > 0 ? sum / count : channel[start];
      } else {
        const idx = Math.floor(this.srcOffset);
        const frac = this.srcOffset - idx;
        const s0 = channel[idx];
        const s1 = idx + 1 < len ? channel[idx + 1] : s0;
        sample = s0 + (s1 - s0) * frac;
      }
      this.out[this.outPos++] = sample;
      this.srcOffset += this.ratio;

      if (this.outPos >= this.frameSize) {
        const copy = new Float32Array(this.out);
        this.port.postMessage(copy, [copy.buffer]);
        this.outPos = 0;
      }
    }
    this.srcOffset -= len;
    return true;
  }
}
registerProcessor('granola-pcm16k-resampler', Pcm16kResamplerProcessor);
`;

export function downsampleTo16k(input: Float32Array, inputSampleRate: number): Float32Array {
  if (inputSampleRate === TARGET_SAMPLE_RATE) {
    return new Float32Array(input);
  }
  const ratio = inputSampleRate / TARGET_SAMPLE_RATE;
  const outputLength = Math.max(1, Math.floor(input.length / ratio));
  const out = new Float32Array(outputLength);
  for (let i = 0; i < outputLength; i++) {
    const srcIndex = i * ratio;
    const idx = Math.floor(srcIndex);
    const frac = srcIndex - idx;
    const s0 = input[idx] ?? 0;
    const s1 = input[idx + 1] ?? s0;
    out[i] = s0 + (s1 - s0) * frac;
  }
  return out;
}

async function acquireAudioStream(
  options: MicOptions,
  preferredDeviceId: string | undefined,
): Promise<MediaStream> {
  const baseConstraints = {
    echoCancellation: options.echoCancellation,
    noiseSuppression: options.noiseSuppression,
    autoGainControl: options.autoGainControl,
    channelCount: 1,
  };

  if (preferredDeviceId !== undefined) {
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: { ...baseConstraints, deviceId: { exact: preferredDeviceId } },
        video: false,
      });
    } catch {
      // Fall back to ideal constraint if the exact device disappeared mid-open.
      return navigator.mediaDevices.getUserMedia({
        audio: { ...baseConstraints, deviceId: { ideal: preferredDeviceId } },
        video: false,
      });
    }
  }

  return navigator.mediaDevices.getUserMedia({
    audio: baseConstraints,
    video: false,
  });
}

export async function openMicrophone(options: MicOptions = DEFAULT_MIC_OPTIONS): Promise<MicStream> {
  const avoidBluetooth = options.preferBuiltInOverBluetooth !== false;
  let preferredDeviceId: string | undefined;
  if (avoidBluetooth && navigator.mediaDevices?.enumerateDevices) {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      preferredDeviceId = selectPreferredMicDeviceId(devices);
    } catch {
      // Best-effort enumeration; fall back to OS default.
    }
  }

  let stream = await acquireAudioStream(options, preferredDeviceId);

  // If device labels were unavailable before permission grant and getUserMedia
  // landed on a Bluetooth/Continuity mic (e.g. AirPods or iPhone), immediately
  // re-enumerate now that labels are unlocked and switch to the clean physical mic.
  const initialLabel = stream.getAudioTracks()[0]?.label ?? '';
  if (
    avoidBluetooth &&
    (BLUETOOTH_INPUT_RE.test(initialLabel) || VIRTUAL_OR_CONTINUITY_INPUT_RE.test(initialLabel)) &&
    navigator.mediaDevices?.enumerateDevices
  ) {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const betterId = selectPreferredMicDeviceId(devices);
      if (betterId !== undefined && betterId !== preferredDeviceId) {
        const replacement = await acquireAudioStream(options, betterId);
        for (const track of stream.getTracks()) track.stop();
        stream = replacement;
      }
    } catch {
      // Keep the opened stream if switching fails.
    }
  }

  // Use 16 kHz + playback latency hint + silent sink (`sinkId: { type: 'none' }`)
  // for this local monitoring/wake-word AudioContext so CoreAudio NEVER opens an
  // output stream (preventing AirPods Auto-Switch hijacking from iPhone) and
  // avoids JS resampling in the AudioWorklet.
  let context: AudioContext;
  try {
    context = createSilentAudioContext({ sampleRate: TARGET_SAMPLE_RATE, latencyHint: 'playback' });
  } catch {
    context = createSilentAudioContext({ latencyHint: 'playback' });
  }
  const source = context.createMediaStreamSource(stream);
  const analyser = context.createAnalyser();
  analyser.fftSize = 1024;
  let analyserConnected = false;

  const buffer = new Float32Array(analyser.fftSize);
  const levelHandlers = new Set<(level: number) => void>();
  let levelTimer: number | undefined;

  const pcmHandlers = new Set<(samples: Float32Array) => void>();
  const endedHandlers = new Set<() => void>();
  let pcmCleanup: (() => void) | undefined;
  let pcmStarting = false;
  let workletModuleLoaded = false;
  let stopped = false;
  let lastPcmTimestamp = 0;

  const primaryTrack = stream.getAudioTracks()[0];
  const inputLabel = primaryTrack?.label ?? '';
  const inputGroupId = primaryTrack?.getSettings?.().groupId;

  const handleTrackEnded = (): void => {
    if (stopped) return;
    for (const handler of endedHandlers) {
      handler();
    }
  };
  primaryTrack?.addEventListener('ended', handleTrackEnded);

  const handleContextStateChange = (): void => {
    if (stopped || pcmHandlers.size === 0) return;
    const state = context.state as string;
    if (state === 'suspended' || state === 'interrupted') {
      void context.resume().catch(() => undefined);
    }
  };
  context.addEventListener('statechange', handleContextStateChange);

  const emitPcm = (samples: Float32Array): void => {
    lastPcmTimestamp = Date.now();
    for (const handler of pcmHandlers) {
      handler(samples);
    }
  };

  const startPcmPipeline = async (): Promise<void> => {
    if (pcmCleanup !== undefined || pcmStarting || pcmHandlers.size === 0) return;
    pcmStarting = true;
    try {
      if (context.state === 'suspended') {
        await context.resume();
      }
      if (context.audioWorklet !== undefined) {
        if (!workletModuleLoaded) {
          const blob = new Blob([WORKLET_SOURCE], { type: 'application/javascript' });
          const url = URL.createObjectURL(blob);
          try {
            await context.audioWorklet.addModule(url);
            workletModuleLoaded = true;
          } finally {
            URL.revokeObjectURL(url);
          }
        }

        if (pcmHandlers.size === 0) return;

        const worklet = new AudioWorkletNode(context, 'granola-pcm16k-resampler', {
          processorOptions: { targetRate: TARGET_SAMPLE_RATE, frameSize: PCM_FRAME_SAMPLES },
        });
        const silentSink = context.createGain();
        silentSink.gain.value = 0;

        worklet.port.onmessage = (event: MessageEvent<Float32Array>) => {
          if (event.data instanceof Float32Array) {
            emitPcm(event.data);
          }
        };

        source.connect(worklet);
        worklet.connect(silentSink);
        silentSink.connect(context.destination);

        pcmCleanup = () => {
          worklet.port.onmessage = null;
          worklet.disconnect();
          silentSink.disconnect();
        };
      } else {
        // Fallback for environments without AudioWorklet.
        const processor = context.createScriptProcessor(4096, 1, 1);
        const silentSink = context.createGain();
        silentSink.gain.value = 0;
        processor.onaudioprocess = (event: AudioProcessingEvent) => {
          const mono = event.inputBuffer.getChannelData(0);
          emitPcm(downsampleTo16k(mono, context.sampleRate));
        };
        source.connect(processor);
        processor.connect(silentSink);
        silentSink.connect(context.destination);
        pcmCleanup = () => {
          processor.onaudioprocess = null;
          processor.disconnect();
          silentSink.disconnect();
        };
      }
    } finally {
      pcmStarting = false;
    }
  };

  const stopPcmPipeline = (): void => {
    pcmCleanup?.();
    pcmCleanup = undefined;
  };

  const tick = (): void => {
    analyser.getFloatTimeDomainData(buffer);
    let sum = 0;
    for (const sample of buffer) sum += sample * sample;
    const level = Math.min(1, Math.sqrt(sum / buffer.length) * 4.5);
    for (const handler of levelHandlers) handler(level);
  };

  return {
    stream,
    inputLabel,
    inputGroupId,
    isAlive() {
      if (stopped) return false;
      const tracks = stream.getAudioTracks();
      return tracks.length > 0 && tracks.some((t) => t.readyState === 'live');
    },
    lastPcmAt() {
      return lastPcmTimestamp;
    },
    onEnded(handler) {
      endedHandlers.add(handler);
      return () => {
        endedHandlers.delete(handler);
      };
    },
    onLevel(handler) {
      levelHandlers.add(handler);
      if (!analyserConnected) {
        source.connect(analyser);
        analyserConnected = true;
      }
      if (levelTimer === undefined) {
        levelTimer = window.setInterval(tick, 66);
      }
      return () => {
        levelHandlers.delete(handler);
        if (levelHandlers.size === 0) {
          if (levelTimer !== undefined) {
            window.clearInterval(levelTimer);
            levelTimer = undefined;
          }
          if (analyserConnected) {
            try {
              source.disconnect(analyser);
            } catch {
              // Ignore if already disconnected.
            }
            analyserConnected = false;
          }
        }
      };
    },
    onPcm16k(handler) {
      pcmHandlers.add(handler);
      void startPcmPipeline();
      return () => {
        pcmHandlers.delete(handler);
        if (pcmHandlers.size === 0) {
          stopPcmPipeline();
        }
      };
    },
    stop() {
      stopped = true;
      primaryTrack?.removeEventListener('ended', handleTrackEnded);
      context.removeEventListener('statechange', handleContextStateChange);
      if (levelTimer !== undefined) window.clearInterval(levelTimer);
      levelHandlers.clear();
      pcmHandlers.clear();
      endedHandlers.clear();
      stopPcmPipeline();
      for (const track of stream.getTracks()) track.stop();
      void context.close();
    },
  };
}
