// Browser & Electron microphone capture as 16 kHz mono PCM with live AnalyserNode level
// for the dictation waveform (adapted from handlemotion/dorks).
import { DICTATION_RATE, levelOf, pcmChunker } from './pcm.js';
import { DictationFailed, type Microphone } from './session.js';

const DENIED =
  "Eevee can't hear you: microphone access is blocked. Allow it for this site in your browser, or for Eevee in System Settings › Privacy & Security › Microphone, then try again.";
const NO_MICROPHONE = 'No microphone found. Connect one and try again.';
const UNSUPPORTED = 'This browser cannot record audio here.';

const WORKLET_CODE = `
class DictationPcmProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch && ch.length) {
      const copy = new Float32Array(ch);
      this.port.postMessage(copy, [copy.buffer]);
    }
    return true;
  }
}
registerProcessor('eevee-dictation-pcm', DictationPcmProcessor);
`;

export function microphoneProblem(e: unknown): DictationFailed {
  const name = (e as { name?: unknown } | null)?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return new DictationFailed('denied', DENIED);
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError' || name === 'NotReadableError') {
    return new DictationFailed('no-microphone', NO_MICROPHONE);
  }
  return new DictationFailed('unsupported', UNSUPPORTED);
}

export function browserMicrophone(): Microphone {
  let mediaStream: MediaStream | undefined;
  let context: AudioContext | undefined;
  let analyser: AnalyserNode | undefined;
  let workletNode: AudioWorkletNode | undefined;
  let scriptNode: ScriptProcessorNode | undefined;
  let sourceNode: MediaStreamAudioSourceNode | undefined;
  let silentGain: GainNode | undefined;
  let pack: ReturnType<typeof pcmChunker> | undefined;
  let samples: Float32Array<ArrayBuffer> | undefined;
  let stopped = false;

  const release = () => {
    try {
      if (workletNode) {
        workletNode.port.onmessage = null;
        workletNode.disconnect();
      }
    } catch {
      // Ignore teardown errors
    }
    workletNode = undefined;
    try {
      if (scriptNode) {
        scriptNode.onaudioprocess = null;
        scriptNode.disconnect();
      }
    } catch {
      // Ignore teardown errors
    }
    scriptNode = undefined;
    try {
      sourceNode?.disconnect();
      analyser?.disconnect();
      silentGain?.disconnect();
    } catch {
      // Ignore teardown errors
    }
    sourceNode = undefined;
    analyser = undefined;
    silentGain = undefined;
    if (mediaStream) {
      for (const track of mediaStream.getTracks()) track.stop();
      mediaStream = undefined;
    }
    void context?.close().catch(() => {});
    context = undefined;
  };

  const attachGraph = async (
    stream: MediaStream,
    rate: number | undefined,
    onAudio: (pcm: Int16Array) => void,
  ) => {
    const ctx = new AudioContext(rate ? { sampleRate: rate } : undefined);
    context = ctx;
    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => {});
    }
    const src = ctx.createMediaStreamSource(stream);
    sourceNode = src;

    const an = ctx.createAnalyser();
    an.fftSize = 1024;
    analyser = an;
    src.connect(an);

    const sink = ctx.createGain();
    sink.gain.value = 0;
    silentGain = sink;

    const chunks = pcmChunker(ctx.sampleRate, onAudio);
    pack = chunks;

    if (ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      const blob = new Blob([WORKLET_CODE], { type: 'application/javascript' });
      const url = URL.createObjectURL(blob);
      try {
        await ctx.audioWorklet.addModule(url);
        const node = new AudioWorkletNode(ctx, 'eevee-dictation-pcm', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
        });
        node.port.onmessage = (event: MessageEvent<Float32Array>) => {
          if (event.data) chunks.push(event.data);
        };
        src.connect(node);
        node.connect(sink);
        sink.connect(ctx.destination);
        workletNode = node;
        return;
      } catch {
        // Fall through to ScriptProcessorNode if AudioWorklet is blocked by CSP/env
      } finally {
        URL.revokeObjectURL(url);
      }
    }

    const legacy = ctx.createScriptProcessor(2048, 1, 1);
    legacy.onaudioprocess = (event) => {
      const ch = event.inputBuffer.getChannelData(0);
      if (ch.length) chunks.push(ch);
    };
    src.connect(legacy);
    legacy.connect(sink);
    sink.connect(ctx.destination);
    scriptNode = legacy;
  };

  return {
    async start(onAudio) {
      if (!navigator.mediaDevices?.getUserMedia || typeof AudioContext === 'undefined') {
        throw new DictationFailed('unsupported', UNSUPPORTED);
      }
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
          video: false,
        });
      } catch (e) {
        throw microphoneProblem(e);
      }

      if (stopped) {
        for (const track of stream.getTracks()) track.stop();
        return;
      }
      mediaStream = stream;

      try {
        await attachGraph(stream, DICTATION_RATE, onAudio);
      } catch (e) {
        // Firefox cannot join a microphone to a context at another rate: fall back to native rate and downsample.
        const savedStream = mediaStream;
        mediaStream = undefined;
        release();
        mediaStream = savedStream;
        if ((e as { name?: unknown } | null)?.name !== 'NotSupportedError') {
          release();
          throw microphoneProblem(e);
        }
        try {
          await attachGraph(stream, undefined, onAudio);
        } catch (again) {
          release();
          throw microphoneProblem(again);
        }
      }

      if (stopped) release();
    },

    level() {
      if (!analyser) return 0;
      if (samples?.length !== analyser.fftSize) samples = new Float32Array(analyser.fftSize);
      analyser.getFloatTimeDomainData(samples);
      return levelOf(samples);
    },

    stop() {
      if (stopped) return;
      stopped = true;
      pack?.flush();
      release();
    },
  };
}
