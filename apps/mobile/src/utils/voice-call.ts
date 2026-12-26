import { DEFAULT_IDLE_TIMEOUT_MS, withTransientRetry } from '@eevee/shared';
import * as Crypto from 'expo-crypto';
import { mediaDevices, RTCPeerConnection, RTCSessionDescription } from 'react-native-webrtc';
import { api, errorMessage } from '@/api/client';
import EeveeAudio from '../../modules/eevee-audio';
import { isModelFarewell, userHangUpDelay } from './farewell';

const WEBRTC_DISCONNECT_GRACE_MS = 6_000;

export type CallPhase = 'idle' | 'connecting' | 'live';

export interface CallTurn {
  source: 'user' | 'model';
  text: string;
  at: number;
}

export interface CallRecord {
  startedAt: number;
  endedAt: number;
  turns: CallTurn[];
}

export interface CallHandle {
  setMuted(muted: boolean): void;
  end(): void;
}

interface CallOptions {
  idleTimeoutMs?: number;
  onLive(): void;
  onError(message: string): void;
  /** Runs once however the call ends. `record` is null if it never connected. */
  onEnded(record: CallRecord | null): void;
}

interface LiveGrant {
  protocol?: 'gemini-live' | 'openai-realtime' | 'openai-live';
  interactionId?: string;
  authToken?: string;
  sdpAnswer?: string;
}

type ServerEvent = Record<string, unknown> & { type?: string };

const eventId = (prefix: string) => `${prefix}_${Crypto.randomUUID().slice(0, 12)}`;

/** Sends one offer that already contains its network candidates: there is no trickle channel. */
function waitForIceGathering(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    let grace: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      clearTimeout(hard);
      clearTimeout(grace);
      pc.onicecandidate = null;
      pc.onicegatheringstatechange = null;
      resolve();
    };
    const hard = setTimeout(finish, 1_500);
    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    pc.onicecandidate = (event) => {
      if (!('candidate' in event && event.candidate)) finish();
      else grace ??= setTimeout(finish, 250);
    };
  });
}

/** A WebRTC voice call with Eevee: audio both ways, with tool calls and transcripts on the data channel. */
export async function startVoiceCall(opts: CallOptions): Promise<CallHandle> {
  await EeveeAudio.prepareForCall();
  let media: Awaited<ReturnType<typeof mediaDevices.getUserMedia>>;
  try {
    media = await mediaDevices.getUserMedia({ audio: true });
  } catch {
    throw new Error('Allow microphone access for Eevee in Settings to make a call.');
  }

  const pc = new RTCPeerConnection();
  for (const track of media.getTracks()) pc.addTrack(track, media);
  const channel = pc.createDataChannel('oai-events');

  const idleTimeoutMs = Math.max(10_000, Math.min(120_000, opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS));
  const turns: CallTurn[] = [];
  const speech = {
    user: { text: '', timer: undefined as ReturnType<typeof setTimeout> | undefined },
    model: { text: '', timer: undefined as ReturnType<typeof setTimeout> | undefined },
  };
  let interactionId = `ios_${Date.now()}`;
  let closed = false;
  let serverInteractionId: string | null = null;
  let liveAt: number | null = null;
  let lastActivityAt = Date.now();
  let toolCalls = 0;
  let idleTimer: ReturnType<typeof setInterval> | undefined;
  let hangUpTimer: ReturnType<typeof setTimeout> | undefined;
  let disconnectGraceTimer: ReturnType<typeof setTimeout> | undefined;

  const send = (payload: Record<string, unknown>) => {
    if (channel.readyState === 'open') channel.send(JSON.stringify(payload));
  };

  const cleanup = () => {
    if (closed) return;
    flush('user');
    flush('model');
    closed = true;
    clearTimeout(disconnectGraceTimer);
    if (serverInteractionId) {
      const idToEnd = serverInteractionId;
      const durationSeconds = Math.max(1, Math.round((Date.now() - (liveAt ?? lastActivityAt)) / 1000));
      void withTransientRetry(
        () =>
          api(`/v1/live/interactions/${encodeURIComponent(idToEnd)}/end`, {
            method: 'POST',
            body: { durationSeconds },
          }),
        { maxAttempts: 2, baseDelayMs: 400 },
      ).catch(() => {});
    }
    clearTimeout(hangUpTimer);
    clearInterval(idleTimer);
    for (const track of media.getTracks()) track.stop();
    media.release();
    channel.close();
    pc.close();
    void EeveeAudio.endCall();
    opts.onEnded(liveAt === null ? null : { startedAt: liveAt, endedAt: Date.now(), turns });
  };

  const hangUp = () => {
    if (closed) return;
    if (channel.readyState !== 'open') return cleanup();
    send({ type: 'session.close' });
    setTimeout(cleanup, 250);
  };

  const hangUpIn = (ms: number) => {
    clearTimeout(hangUpTimer);
    hangUpTimer = setTimeout(hangUp, ms);
  };
  const cancelHangUp = () => {
    clearTimeout(hangUpTimer);
    hangUpTimer = undefined;
  };

  function flush(source: 'user' | 'model') {
    const buffer = speech[source];
    clearTimeout(buffer.timer);
    const text = buffer.text.trim();
    buffer.text = '';
    if (!text || closed) return;
    turns.push({ source, text, at: Date.now() });
    if (source === 'user') {
      const delay = userHangUpDelay(text);
      if (delay !== null) hangUpIn(delay);
    } else if (hangUpTimer !== undefined || (toolCalls === 0 && isModelFarewell(text))) {
      hangUpIn(350);
    }
  }

  const goLive = () => {
    if (closed || liveAt !== null) return;
    liveAt = Date.now();
    lastActivityAt = Date.now();
    idleTimer = setInterval(() => {
      if (toolCalls === 0 && Date.now() - lastActivityAt >= idleTimeoutMs) hangUp();
    }, 1_000);
    opts.onLive();
  };

  const runTool = async (callId: string, name: string, input: Record<string, unknown>) => {
    const reply = (output: string) =>
      send({
        type: 'response.item.create',
        event_id: eventId('tool_result'),
        item: { type: 'function_call_output', call_id: callId, output },
      });
    if (name === 'end_call') {
      reply(JSON.stringify({ ok: true }));
      hangUpIn(1_200);
      return;
    }
    cancelHangUp();
    toolCalls += 1;
    let output: string;
    try {
      const res = await withTransientRetry(
        () =>
          api('/v1/tools/call', {
            method: 'POST',
            body: { toolName: name, input, callId, sessionId: interactionId },
          }),
        { maxAttempts: 3, baseDelayMs: 350 },
      );
      output = JSON.stringify(res ?? { ok: true });
    } catch (err) {
      output = JSON.stringify({ ok: false, error: errorMessage(err, 'Tool execution failed') });
    }
    toolCalls -= 1;
    lastActivityAt = Date.now();
    if (closed) return;
    reply(output);
    send({ type: 'response.create', event_id: eventId('continue') });
  };

  const onServerEvent = (ev: ServerEvent) => {
    switch (ev.type) {
      case 'session.started':
      case 'session.created':
      case 'session.updated':
        goLive();
        return;
      case 'session.input_transcript.delta':
      case 'session.output_transcript.delta': {
        if (typeof ev.delta !== 'string' || !ev.delta) return;
        lastActivityAt = Date.now();
        const source = ev.type === 'session.input_transcript.delta' ? 'user' : 'model';
        // Someone still talking means the goodbye was not one.
        if (source === 'user') cancelHangUp();
        flush(source === 'user' ? 'model' : 'user');
        const buffer = speech[source];
        buffer.text += ev.delta;
        clearTimeout(buffer.timer);
        buffer.timer = setTimeout(() => flush(source), 900);
        return;
      }
      case 'response.event': {
        lastActivityAt = Date.now();
        const nested = ev.event as { type?: string; item?: Record<string, unknown> } | undefined;
        const item = nested?.type === 'response.output_item.done' ? nested.item : undefined;
        if (item?.type !== 'function_call' || typeof item.name !== 'string') return;
        let input: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse(String(item.arguments || '{}'));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) input = parsed as typeof input;
        } catch {
          // The tool reports what is missing.
        }
        void runTool(String(item.call_id ?? ''), item.name, input);
        return;
      }
      case 'session.closed':
        cleanup();
        return;
      case 'error': {
        const error = (ev.error ?? {}) as { code?: string; message?: string };
        if (error.code !== 'responses_validation_failed') opts.onError(error.message ?? 'Voice session error');
      }
    }
  };

  channel.onopen = goLive;
  channel.onclose = cleanup;
  channel.onmessage = (message) => {
    if (!('data' in message)) return;
    try {
      onServerEvent(JSON.parse(String(message.data)) as ServerEvent);
    } catch {
      // Not a JSON event.
    }
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') {
      clearTimeout(disconnectGraceTimer);
      disconnectGraceTimer = undefined;
      return;
    }
    if (pc.connectionState === 'disconnected') {
      if (!disconnectGraceTimer) {
        disconnectGraceTimer = setTimeout(() => {
          disconnectGraceTimer = undefined;
          if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') cleanup();
        }, WEBRTC_DISCONNECT_GRACE_MS);
      }
      return;
    }
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') cleanup();
  };

  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGathering(pc);
    const sdpOffer = pc.localDescription?.sdp || offer.sdp;

    const grant = await withTransientRetry(
      () =>
        api<LiveGrant>('/v1/live/interactions', {
          method: 'POST',
          body: {
            model: 'gpt-live-1.2',
            sdpOffer,
            language: Intl.DateTimeFormat().resolvedOptions().locale,
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          },
        }),
      { maxAttempts: 3, baseDelayMs: 400 },
    );
    if (grant.interactionId) {
      interactionId = grant.interactionId;
      serverInteractionId = grant.interactionId;
    }

    let sdpAnswer = grant.sdpAnswer ?? '';
    if (!sdpAnswer && grant.protocol === 'openai-realtime' && grant.authToken) {
      sdpAnswer = await withTransientRetry(
        async () => {
          const res = await fetch('https://api.openai.com/v1/realtime/calls', {
            method: 'POST',
            headers: { Authorization: `Bearer ${grant.authToken}`, 'Content-Type': 'application/sdp' },
            body: sdpOffer,
          });
          if (!res.ok) {
            const err = new Error(`Could not connect the call (${res.status}).`) as Error & { status?: number };
            err.status = res.status;
            throw err;
          }
          return res.text();
        },
        { maxAttempts: 2, baseDelayMs: 400 },
      );
    }
    if (!sdpAnswer.trim()) throw new Error('Could not connect the call. Try again.');
    if (!closed) await pc.setRemoteDescription(new RTCSessionDescription({ type: 'answer', sdp: sdpAnswer }));
  } catch (err) {
    cleanup();
    throw err;
  }

  return {
    setMuted(muted) {
      for (const track of media.getAudioTracks()) track.enabled = !muted;
    },
    end: hangUp,
  };
}
