import type { DeferredToolResult } from '@granola/shared';
import { openMicrophone, type MicStream } from '../audio/mic.js';
import { OpenWakeWordDetector } from '../audio/wakeword.js';
import { BackendClient } from '../backend-client.js';
import '../bridge.js';
import { IdleWatchdog } from '../session/idle-watchdog.js';
import { LiveSession } from '../session/live-session.js';

/**
 * Renderer entry point.
 *
 * This is where the mic, the wake word and the WebRTC session live, because
 * that is where the browser media APIs are. The main process owns the tray and
 * the confirmation surfaces.
 */

const bridge = window.granola;
const logEl = document.getElementById('log');
const stateEl = document.getElementById('state');

function log(message: string): void {
  if (logEl === null) return;
  const line = document.createElement('div');
  line.textContent = `${new Date().toLocaleTimeString()}  ${message}`;
  logEl.prepend(line);
}

function setState(text: string): void {
  if (stateEl !== null) stateEl.textContent = text;
}

async function boot(): Promise<void> {
  const config = await bridge.config();
  const backend = new BackendClient(config.backendUrl);

  let mic: MicStream;
  try {
    mic = await openMicrophone({ echoCancellation: true, noiseSuppression: true, autoGainControl: true });
  } catch (error) {
    setState('Microphone unavailable');
    bridge.reportState({ phase: 'error', detail: 'microphone denied' });
    log(`Microphone error: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }

  let session: LiveSession | undefined;
  let watchdog: IdleWatchdog | undefined;

  const detector = new OpenWakeWordDetector({
    modelPath: config.wakeModelPath,
    threshold: config.wakeThreshold,
    onDetected: () => void startSession('wake word'),
    onError: (error) => log(error.message),
  });

  const wakeReady = await detector.load();
  log(
    wakeReady
      ? 'Wake word loaded.'
      : 'Wake word unavailable: press and hold Space to talk instead. See the TODO in src/audio/wakeword.ts.',
  );
  bridge.reportState({ phase: wakeReady ? 'listening' : 'idle', detail: wakeReady ? '' : 'push to talk' });
  setState(wakeReady ? 'Listening for the wake word' : 'Push to talk: press Space');

  async function startSession(reason: string): Promise<void> {
    if (session !== undefined) return;
    log(`Session start (${reason}).`);
    setState('Connecting');
    bridge.reportState({ phase: 'live' });

    const next = new LiveSession({
      backend,
      config: { liveEndpoint: undefined, thinkingLevel: config.thinkingLevel },
      callbacks: {
        onState: (state, detail) => {
          setState(`${state}${detail === undefined ? '' : ` (${detail})`}`);
          log(`Session ${state}${detail === undefined ? '' : `: ${detail}`}`);
          if (state === 'closed' || state === 'idle') {
            session = undefined;
            watchdog?.stop();
            bridge.reportState({ phase: 'listening' });
          }
        },
        onTranscript: (text) => log(`> ${text}`),
        onResult: (result: DeferredToolResult) => log(`result ${result.name}: ${JSON.stringify(result.output)}`),
      },
    });
    session = next;

    watchdog = new IdleWatchdog({
      timeoutMs: config.idleTimeoutMs,
      onSilence: () => void next.complete('silence'),
    });
    watchdog.start();
    const unsubscribe = mic.onLevel((level) => watchdog?.noteLevel(level));

    try {
      await next.start(mic.stream);
    } catch (error) {
      log(`Session failed: ${error instanceof Error ? error.message : String(error)}`);
      unsubscribe();
      await next.complete('error');
      session = undefined;
    }
  }

  // Push-to-talk fallback. Also useful before the ONNX model is wired.
  window.addEventListener('keydown', (event) => {
    if (event.code === 'Space' && event.repeat === false) void startSession('space bar');
  });

  // Approvals arriving from the tray while a session is live are spoken back.
  bridge.onConfirmation((request) => {
    log(`Waiting for confirmation: ${request.summary}`);
  });
}

void boot();
