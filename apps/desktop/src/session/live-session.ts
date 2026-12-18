import type {
  DeferredToolResult,
  LiveFunctionCall,
  LiveFunctionResult,
  LiveSessionState,
  LiveTeardownReason,
} from '@granola/shared';
import type { BackendClient } from '../backend-client.js';

/**
 * WebRTC session against gemini-live-duplex-1.
 *
 * Lifecycle, in order:
 *   1. local wake word fires (never a remote trigger, because billing starts here)
 *   2. ask the backend for an ephemeral token
 *   3. register the session and get its silent context seed
 *   4. negotiate WebRTC, streaming mic audio (echo-cancelled)
 *   5. close explicitly on sign-off or after the silence timeout
 */

export interface LiveSessionConfig {
  /** TODO(verify): the current WebRTC entry point for duplex 1. */
  liveEndpoint: string | undefined;
  thinkingLevel: 'low' | 'medium' | 'high';
}

export interface LiveSessionCallbacks {
  onState: (state: LiveSessionState, detail?: string) => void;
  onTranscript?: (text: string) => void;
  onResult?: (result: DeferredToolResult) => void;
}

const SIGN_OFF = /\b(thanks|thank you|that'?s all|that is all|we'?re done|goodbye|bye|stop listening)\b/i;

export function detectSignOff(text: string): boolean {
  return SIGN_OFF.test(text);
}

export class LiveSession {
  private pc: RTCPeerConnection | undefined;
  private channel: RTCDataChannel | undefined;
  private sessionId: string | undefined;
  private closed = false;

  constructor(
    private readonly deps: {
      backend: BackendClient;
      config: LiveSessionConfig;
      callbacks: LiveSessionCallbacks;
    },
  ) {}

  get id(): string | undefined {
    return this.sessionId;
  }

  get state(): LiveSessionState {
    if (this.closed) return 'closed';
    if (this.pc === undefined) return 'idle';
    return this.pc.connectionState === 'connected' ? 'live' : 'connecting';
  }

  async start(stream: MediaStream): Promise<void> {
    const { backend, config, callbacks } = this.deps;
    this.closed = false;
    callbacks.onState('connecting');

    if (config.liveEndpoint === undefined) {
      // TODO(verify): set GRANOLA_LIVE_ENDPOINT once the duplex 1 WebRTC URL is
      // confirmed. Failing loudly here beats a session that looks live and is not.
      throw new Error(
        'GRANOLA_LIVE_ENDPOINT is not set. The WebRTC entry point for gemini-live-duplex-1 ' +
          'must be configured before a live session can start.',
      );
    }

    const token = await backend.mintToken();
    const session = await backend.registerSession('recent preferences, active tasks and last conversation');
    this.sessionId = session.sessionId;

    const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
    this.pc = pc;

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') callbacks.onState('live');
      if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        void this.complete('error');
      }
    };

    const channel = pc.createDataChannel('granola-events');
    this.channel = channel;
    channel.onmessage = (event: MessageEvent<string>) => this.handleEvent(event.data);

    for (const track of stream.getAudioTracks()) pc.addTrack(track, stream);

    const offer = await pc.createOffer({ offerToReceiveAudio: true });
    await pc.setLocalDescription(offer);

    // TODO(verify): the exact session-setup call for duplex 1 (SDP exchange
    // and the session_idle_timeout / thinking_level fields) is not implemented
    // against a live endpoint yet. This is the seam.
    const response = await fetch(`${config.liveEndpoint}?access_token=${encodeURIComponent(token.token)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/sdp' },
      body: offer.sdp ?? '',
    });
    if (!response.ok) {
      await this.complete('error');
      throw new Error(`Live session handshake failed (${response.status}): ${(await response.text()).slice(0, 300)}`);
    }
    await pc.setRemoteDescription({ type: 'answer', sdp: await response.text() });

    // Context is injected with input_mode: "silent" so it is absorbed, not read out.
    if (session.context !== '') this.sendContext(session.context);
  }

  private sendContext(context: string): void {
    this.send({
      type: 'input_mode',
      input_mode: 'silent',
      content: context,
    });
  }

  private handleEvent(raw: string): void {
    let event: unknown;
    try {
      event = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof event !== 'object' || event === null) return;
    const candidate = event as Record<string, unknown>;

    if (candidate.type === 'function_call') {
      void this.runFunctionCall(candidate as unknown as LiveFunctionCall);
      return;
    }
    if (candidate.type === 'function_result') {
      this.deps.callbacks.onResult?.({
        callId: String(candidate.callId ?? ''),
        sessionId: this.sessionId ?? '',
        name: String(candidate.name ?? ''),
        output: candidate.output,
        scheduling: (candidate.scheduling as DeferredToolResult['scheduling']) ?? 'WHEN_IDLE',
      });
      return;
    }
    if (candidate.type === 'response.text' || candidate.type === 'transcript') {
      const text = typeof candidate.text === 'string' ? candidate.text : '';
      this.deps.callbacks.onTranscript?.(text);
      if (detectSignOff(text)) void this.complete('sign_off');
    }
  }

  private async runFunctionCall(call: LiveFunctionCall): Promise<void> {
    if (this.sessionId === undefined) return;
    let toolInput: unknown = {};
    try {
      toolInput = call.argumentsJson.trim() === '' ? {} : JSON.parse(call.argumentsJson);
    } catch {
      toolInput = {};
    }
    try {
      const result = await this.deps.backend.callTool({
        callId: call.callId,
        toolName: call.name,
        toolInput,
        sessionId: this.sessionId,
      });
      const payload: LiveFunctionResult = {
        type: 'function_result',
        callId: result.callId,
        name: String(result.toolName),
        output: result.error ?? result.output ?? null,
        scheduling: result.scheduling,
      };
      this.send(payload);
    } catch (error) {
      this.send({
        type: 'function_result',
        callId: call.callId,
        name: call.name,
        output: { error: error instanceof Error ? error.message : String(error) },
        scheduling: 'INTERRUPT',
      } satisfies LiveFunctionResult);
    }
  }

  private send(payload: unknown): void {
    if (this.channel?.readyState === 'open') this.channel.send(JSON.stringify(payload));
  }

  /** Explicit teardown. Call it on sign-off, on silence, and on quit. */
  async complete(reason: LiveTeardownReason): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.deps.callbacks.onState('closing', reason);

    this.send({ type: 'session.complete' });
    this.channel?.close();
    this.channel = undefined;
    this.pc?.close();
    this.pc = undefined;

    if (this.sessionId !== undefined) {
      await this.deps.backend.closeSession(this.sessionId).catch(() => undefined);
    }
    this.deps.callbacks.onState('closed', reason);
  }
}
