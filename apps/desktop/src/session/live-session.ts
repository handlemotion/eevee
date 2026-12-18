import { GoogleGenAI, InteractionWebRTCTransport, type InteractionWebRTCConnection } from '@google/genai';
import type { DeferredToolResult, LiveSessionState, LiveTeardownReason } from '@granola/shared';
import type { LiveInteractionGrant } from '../live/interactions.js';
import { RollingCaptions, type CaptionRow, type TranscriptWireEvent } from './rolling-captions.js';

/**
 * Full-duplex WebRTC voice session against Google's Live Interactions API
 * (`gemini-live-duplex-1` or `gemini-live-1`).
 *
 * Lifecycle:
 *   1. Local wake word ("Hey Granola") or manual trigger fires.
 *   2. Main process creates the interaction and mints an ephemeral auth_token
 *      (the long-lived GEMINI_API_KEY never enters the renderer).
 *   3. Renderer connects directly to Google over WebRTC via
 *      `InteractionWebRTCTransport`, streaming echo-cancelled mic audio over
 *      RTP and receiving Granola's voice directly into an <audio> element.
 *   4. Overlapping user/model transcripts, tool calls, and reconnection
 *      notices stream over the `"events"` DataChannel.
 *   5. Explicit `session.complete()` on sign-off, silence timeout, or user
 *      stop — so billing stops the moment the conversation ends.
 */

export interface LiveToolHandler {
  (call: { callId: string; name: string; arguments: Record<string, unknown> }): Promise<{
    isError?: boolean;
    result: unknown;
  }>;
}

export interface LiveSessionCallbacks {
  onState: (state: LiveSessionState, detail?: string) => void;
  onCaptions?: (rows: CaptionRow[]) => void;
  onTranscript?: (source: 'user' | 'model', text: string) => void;
  onActivity?: () => void;
  onResult?: (result: DeferredToolResult) => void;
  onLog?: (message: string) => void;
}

export interface LiveSessionDeps {
  createGrant: () => Promise<LiveInteractionGrant>;
  revokeGrant?: (grant: { interactionId: string; authToken: string }) => Promise<void>;
  onToolCall?: LiveToolHandler;
  audioElement: HTMLAudioElement;
  callbacks: LiveSessionCallbacks;
}

const SIGN_OFF = /\b(thanks granola|thank you granola|that'?s all|that is all|we'?re done|goodbye|bye granola|stop listening)\b/i;

export function detectSignOff(text: string): boolean {
  return SIGN_OFF.test(text);
}

interface RawServerEvent extends TranscriptWireEvent {
  status?: string;
  call_id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
  error?: { code?: unknown; message?: unknown };
}

export class LiveSession {
  private connection: InteractionWebRTCConnection | undefined;
  private transport: InteractionWebRTCTransport | undefined;
  private grant: LiveInteractionGrant | undefined;
  private closed = false;
  private completing = false;
  private muted = false;
  private currentState: LiveSessionState = 'idle';
  private readonly captions = new RollingCaptions();

  constructor(private readonly deps: LiveSessionDeps) {}

  get id(): string | undefined {
    return this.grant?.interactionId;
  }

  get state(): LiveSessionState {
    return this.currentState;
  }

  get isMuted(): boolean {
    return this.muted;
  }

  private setState(state: LiveSessionState, detail?: string): void {
    this.currentState = state;
    this.deps.callbacks.onState(state, detail);
  }

  async start(mediaStream: MediaStream): Promise<void> {
    this.closed = false;
    this.completing = false;
    this.muted = false;
    this.captions.clear();
    this.deps.callbacks.onCaptions?.([]);
    this.setState('connecting', 'Minting ephemeral token');

    const grant = await this.deps.createGrant();
    if (this.closed) {
      void this.deps.revokeGrant?.({ interactionId: grant.interactionId, authToken: grant.authToken });
      return;
    }
    this.grant = grant;
    this.deps.callbacks.onLog?.(`Interaction ${grant.interactionId.slice(0, 14)}… (${grant.model}, voice ${grant.voice})`);
    this.setState('connecting', 'Connecting WebRTC');

    const clientAi = new GoogleGenAI({
      apiKey: grant.authToken,
      apiVersion: 'v1beta',
    });

    const transport = new InteractionWebRTCTransport({
      mediaStream,
      audioElement: this.deps.audioElement,
    });
    this.transport = transport;

    const connection = await clientAi.interactions.connect(
      grant.interactionId,
      {
        transport,
        api_version: 'v1beta',
      },
      { timeout: 30_000 },
    );

    if (this.closed) {
      connection.detach();
      return;
    }

    this.connection = connection;
    this.setState('live');
    void this.runReceiveLoop(clientAi, grant, transport, connection);
  }

  setMuted(muted: boolean): boolean {
    this.muted = muted;
    if (this.connection !== undefined) {
      this.connection.transport.setAudioEnabled(!muted);
    }
    return this.muted;
  }

  private async runReceiveLoop(
    clientAi: GoogleGenAI,
    grant: LiveInteractionGrant,
    transport: InteractionWebRTCTransport,
    initialConnection: InteractionWebRTCConnection,
  ): Promise<void> {
    let activeConnection: InteractionWebRTCConnection | undefined = initialConnection;

    try {
      while (!this.closed && activeConnection !== undefined) {
        let shouldReconnect = false;

        for await (const raw of activeConnection.receive()) {
          if (this.closed) break;
          const event = raw as unknown as RawServerEvent;
          const etype = event.event_type;

          if (etype === 'interaction.connected') {
            this.deps.callbacks.onActivity?.();
            this.setState('live');
            continue;
          }

          if (
            etype === 'output.transcript.start' ||
            etype === 'output.transcript.delta' ||
            etype === 'output.transcript.stop'
          ) {
            this.deps.callbacks.onActivity?.();
            const update = this.captions.handleEvent(event);
            this.deps.callbacks.onCaptions?.(update.rows);
            if (update.completedTurn !== undefined) {
              this.deps.callbacks.onTranscript?.(update.completedTurn.source, update.completedTurn.text);
              if (update.completedTurn.source === 'user' && detectSignOff(update.completedTurn.text)) {
                void this.complete('sign_off');
              }
            }
            continue;
          }

          if (etype === 'interaction.status_update') {
            if (event.status === 'in_progress' || event.status === 'requires_action') {
              this.deps.callbacks.onActivity?.();
            } else if (event.status === 'failed') {
              this.deps.callbacks.onLog?.('Server reported interaction failed.');
              void this.complete('error');
              return;
            }
            continue;
          }

          if (etype === 'function_call') {
            this.deps.callbacks.onActivity?.();
            void this.handleFunctionCall(activeConnection, event);
            continue;
          }

          if (etype === 'interaction.requires_reconnection') {
            this.deps.callbacks.onLog?.('Server draining leg; reconnecting seamlessly…');
            shouldReconnect = true;
            activeConnection.detach();
            break;
          }

          if (etype === 'interaction.completed' || etype === 'interaction.cancelled') {
            if (!this.closed) {
              await this.finalize('sign_off');
            }
            return;
          }

          if (etype === 'error') {
            const msg =
              typeof event.error?.message === 'string'
                ? event.error.message
                : 'Live voice session encountered a server error';
            this.deps.callbacks.onLog?.(`Server error: ${msg}`);
            await this.finalize('error', msg);
            return;
          }
        }

        if (shouldReconnect && !this.closed) {
          this.setState('connecting', 'Reconnecting');
          activeConnection = await clientAi.interactions.connect(
            grant.interactionId,
            {
              transport,
              api_version: 'v1beta',
            },
            { timeout: 30_000 },
          );
          this.connection = activeConnection;
          if (this.muted) {
            activeConnection.transport.setAudioEnabled(false);
          }
          this.setState('live');
        } else {
          break;
        }
      }
    } catch (error) {
      if (!this.closed) {
        const message = error instanceof Error ? error.message : String(error);
        this.deps.callbacks.onLog?.(`Connection ended: ${message}`);
        await this.finalize('error', message);
      }
      return;
    }

    if (!this.closed) {
      await this.finalize('sign_off');
    }
  }

  private async handleFunctionCall(connection: InteractionWebRTCConnection, event: RawServerEvent): Promise<void> {
    const callId = typeof event.call_id === 'string' ? event.call_id : '';
    const name = typeof event.name === 'string' ? event.name : '';
    const args = typeof event.arguments === 'object' && event.arguments !== null ? event.arguments : {};
    if (callId === '' || name === '') return;

    this.deps.callbacks.onLog?.(`Tool call: ${name}`);

    if (this.deps.onToolCall === undefined) {
      await connection
        .send({
          event_type: 'function_result',
          call_id: callId,
          name,
          is_error: true,
          result: { error: 'Local tool sidecar is not connected.' },
        } as never)
        .catch(() => undefined);
      return;
    }

    try {
      const outcome = await this.deps.onToolCall({ callId, name, arguments: args });
      this.deps.callbacks.onResult?.({
        callId,
        sessionId: this.grant?.interactionId ?? '',
        name,
        output: outcome.result,
        scheduling: 'WHEN_IDLE',
      });
      if (this.closed) return;
      await connection
        .send({
          event_type: 'function_result',
          call_id: callId,
          name,
          is_error: outcome.isError === true,
          result: outcome.result,
        } as never)
        .catch(() => undefined);
    } catch (error) {
      if (this.closed) return;
      await connection
        .send({
          event_type: 'function_result',
          call_id: callId,
          name,
          is_error: true,
          result: { error: error instanceof Error ? error.message : String(error) },
        } as never)
        .catch(() => undefined);
    }
  }

  /** Explicit teardown. Call on sign-off, silence timeout, user stop, or quit. */
  async complete(reason: LiveTeardownReason): Promise<void> {
    if (this.closed || this.completing) return;
    this.completing = true;
    this.setState('closing', reason);

    try {
      if (this.connection !== undefined) {
        await Promise.race([
          this.connection.complete().catch(() => undefined),
          new Promise<void>((resolve) => setTimeout(resolve, 1500)),
        ]);
      }
    } finally {
      await this.finalize(reason);
    }
  }

  private async finalize(reason: LiveTeardownReason, detail?: string): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.completing = false;

    const conn = this.connection;
    this.connection = undefined;
    try {
      conn?.detach();
    } catch {
      // Already closed.
    }

    const transport = this.transport;
    this.transport = undefined;
    try {
      transport?.close();
    } catch {
      // Already closed.
    }

    this.deps.audioElement.srcObject = null;

    const grant = this.grant;
    this.grant = undefined;
    if (grant !== undefined && this.deps.revokeGrant !== undefined) {
      void this.deps.revokeGrant({ interactionId: grant.interactionId, authToken: grant.authToken });
    }

    this.setState('closed', detail ?? reason);
  }
}
