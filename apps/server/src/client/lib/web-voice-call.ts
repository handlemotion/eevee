import { DEFAULT_IDLE_TIMEOUT_MS, withTransientRetry } from '@eevee/shared';
import { api } from '../api.js';

const WEBRTC_DISCONNECT_GRACE_MS = 6_000;

export type WebVoicePhase = 'idle' | 'connecting' | 'live';

export interface WebCallTurn {
  source: 'user' | 'model';
  text: string;
  at: number;
}

export interface WebCallRecord {
  startedAt: number;
  endedAt: number;
  turns: WebCallTurn[];
}

const EXPLICIT_HANG_UP =
  /(?:^|[\s,¡!¿?.;:])(?:hang up|end(?: the)? call|close(?: the)? call|stop listening|colgar|cuelga(?:le)?|cu[eé]lgale|cuelga(?: la)? llamada|termina(?:r)?(?: la)? llamada|cierra(?: la)? llamada|corta(?:r)?(?: la)? llamada|deja de escuchar|(?:ya )?puedes colgar)(?=$|[\s,!.?.;:])/i;

const EXPLICIT_SIGN_OFF =
  /(?:^|[\s,¡!¿?.;:])(?:thanks (?:eevee|granola)|thank you (?:eevee|granola)|gracias (?:eevee|granola)|that'?s all|that is all|we'?re done|i'?m done|goodbye|bye (?:eevee|granola)|bye[- ]?bye|see ya|talk(?: to you)? later|catch you later|good ?night(?: (?:eevee|granola))?|adi[oó]s|chao|chau|hasta luego|hasta pronto|nos vemos|ya es todo|eso es todo|hablamos luego|hablamos pronto|buenas noches(?: (?:eevee|granola))?)(?=$|[\s,!.?.;:])/i;

const FAREWELL_CORE =
  '(?:bye[- ]?bye|bye|goodbye|talk(?: to you)? (?:later|soon)|speak(?: to you)? (?:later|soon)|chat (?:later|soon)|see (?:ya|you)(?: (?:later|soon))?|catch you later|take care|have a (?:good|great|nice) (?:one|day|night|evening)|good ?night|later|adi[oó]s|chao|chau|nos vemos|hasta luego|hasta pronto|cu[ií]date|que descanses|buenas noches|hablamos (?:luego|pronto))';

const MODEL_FAREWELL = new RegExp(
  `^[¡!]*(?:(?:oh|ok|okay|okey|alright|all right|cool|great|awesome|perfect|perfecto|got it|sounds good|sure|no problem|anytime|you'?re welcome|of course|happy to help|listo|claro|sale|vale|con gusto|de nada|por supuesto|bueno)[,!¡.\\s]+)*${FAREWELL_CORE}(?:[,!¡.\\s]+${FAREWELL_CORE})*(?:\\s+(?:for now|then|por ahora)|,\\s*[\\p{L}][\\p{L}'-]{0,20})?[.!?\\u2026]*$`,
  'iu',
);

interface CloudLiveGrant {
  provider: 'gemini' | 'openai';
  protocol?: 'gemini-live' | 'openai-realtime' | 'openai-live';
  interactionId: string;
  authToken: string;
  sdpAnswer?: string;
  model: string;
  voice: string;
}

export interface WebVoiceCallHandle {
  setMuted(muted: boolean): void;
  end(): Promise<void>;
}

function makeEventId(prefix: string): string {
  const rand =
    typeof crypto?.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 12)
      : Math.random().toString(36).slice(2, 14);
  return `${prefix}_${rand}`;
}

function waitForIceGathering(pc: RTCPeerConnection, timeoutMs = 1500, candidateGraceMs = 250): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    let graceTimer: number | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      window.clearTimeout(hardTimer);
      if (graceTimer !== undefined) window.clearTimeout(graceTimer);
      pc.removeEventListener('icegatheringstatechange', onState);
      pc.removeEventListener('icecandidate', onCandidate);
      resolve();
    };
    const hardTimer = window.setTimeout(finish, timeoutMs);
    const onState = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    const onCandidate = (event: RTCPeerConnectionIceEvent) => {
      if (event.candidate === null) {
        finish();
        return;
      }
      if (graceTimer === undefined) {
        graceTimer = window.setTimeout(finish, candidateGraceMs);
      }
    };
    pc.addEventListener('icegatheringstatechange', onState);
    pc.addEventListener('icecandidate', onCandidate);
    onState();
  });
}

/**
 * Connects a live WebRTC voice call directly from the web browser to Eevee's
 * `/v1/live/interactions` endpoint (OpenAI GPT-Live / Realtime) and wires
 * durable cloud tool execution (`/v1/tools/call`) + `end_call` + idle auto-close.
 */
export async function startWebVoiceCall(opts: {
  onPhaseChange: (phase: WebVoicePhase) => void;
  onError?: (message: string) => void;
  onEnded?: (record: WebCallRecord | null) => void;
  idleTimeoutMs?: number;
}): Promise<WebVoiceCallHandle> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('Microphone access is not available in this browser.');
  }

  opts.onPhaseChange('connecting');

  let mediaStream: MediaStream;
  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  } catch (err) {
    opts.onPhaseChange('idle');
    throw new Error(
      err instanceof Error && err.name === 'NotAllowedError'
        ? 'Microphone permission was denied.'
        : 'Could not access your microphone.',
    );
  }

  const pc = new RTCPeerConnection();
  const audioEl = document.createElement('audio');
  audioEl.autoplay = true;
  audioEl.setAttribute('playsinline', 'true');
  audioEl.style.display = 'none';
  document.body.appendChild(audioEl);

  for (const track of mediaStream.getTracks()) {
    pc.addTrack(track, mediaStream);
  }

  const dc = pc.createDataChannel('oai-events');
  const sendDc = (payload: Record<string, unknown>) => {
    if (dc.readyState === 'open') {
      dc.send(JSON.stringify(payload));
    }
  };

  const idleTimeoutMs = Math.max(10_000, Math.min(120_000, opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS));
  const turns: WebCallTurn[] = [];
  let closed = false;
  let interactionId = `web_${Date.now()}`;
  let serverInteractionId: string | null = null;
  let callStartedAt: number | null = null;
  let lastActivityAt = Date.now();
  let activeToolCalls = 0;
  let idleInterval: number | undefined;
  let autoCloseTimer: number | undefined;
  let disconnectGraceTimer: number | undefined;
  const transcriptBuffers: Record<'user' | 'model', { text: string; timer: number | undefined }> = {
    user: { text: '', timer: undefined },
    model: { text: '', timer: undefined },
  };

  const clearAutoClose = () => {
    if (autoCloseTimer !== undefined) {
      window.clearTimeout(autoCloseTimer);
      autoCloseTimer = undefined;
    }
  };

  const cleanup = () => {
    if (closed) return;
    flushTranscriptTurn('user');
    flushTranscriptTurn('model');
    closed = true;
    if (disconnectGraceTimer !== undefined) {
      window.clearTimeout(disconnectGraceTimer);
      disconnectGraceTimer = undefined;
    }
    const endedAt = Date.now();
    if (serverInteractionId) {
      const durationSeconds = Math.max(1, Math.round((endedAt - (callStartedAt ?? lastActivityAt)) / 1000));
      void fetch(`/v1/live/interactions/${encodeURIComponent(serverInteractionId)}/end`, {
        method: 'POST',
        credentials: 'include',
        keepalive: true,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ durationSeconds }),
      }).catch(() => {});
    }
    clearAutoClose();
    if (idleInterval !== undefined) {
      window.clearInterval(idleInterval);
      idleInterval = undefined;
    }
    if (transcriptBuffers.user.timer !== undefined) window.clearTimeout(transcriptBuffers.user.timer);
    if (transcriptBuffers.model.timer !== undefined) window.clearTimeout(transcriptBuffers.model.timer);
    window.removeEventListener('pagehide', onPageUnload);
    window.removeEventListener('beforeunload', onPageUnload);
    for (const track of mediaStream.getTracks()) {
      try {
        track.stop();
      } catch {
        // ignore
      }
    }
    try {
      dc.close();
    } catch {
      // ignore
    }
    try {
      pc.close();
    } catch {
      // ignore
    }
    audioEl.srcObject = null;
    audioEl.remove();
    opts.onPhaseChange('idle');
    opts.onEnded?.(callStartedAt === null ? null : { startedAt: callStartedAt, endedAt, turns });
  };

  const sendCloseAndCleanup = (graceMs = 250) => {
    if (closed) return;
    if (dc.readyState === 'open') {
      try {
        dc.send(JSON.stringify({ type: 'session.close' }));
      } catch {
        // ignore
      }
      if (graceMs > 0) {
        window.setTimeout(cleanup, graceMs);
        return;
      }
    }
    cleanup();
  };

  function onPageUnload() {
    sendCloseAndCleanup(0);
  }
  window.addEventListener('pagehide', onPageUnload);
  window.addEventListener('beforeunload', onPageUnload);

  const scheduleAutoClose = (delayMs: number) => {
    if (closed) return;
    clearAutoClose();
    autoCloseTimer = window.setTimeout(() => {
      autoCloseTimer = undefined;
      sendCloseAndCleanup(250);
    }, delayMs);
  };

  const flushTranscriptTurn = (source: 'user' | 'model') => {
    const buf = transcriptBuffers[source];
    if (buf.timer !== undefined) {
      window.clearTimeout(buf.timer);
      buf.timer = undefined;
    }
    const text = buf.text.trim();
    buf.text = '';
    if (!text || closed) return;
    turns.push({ source, text, at: Date.now() });

    if (source === 'user') {
      if (EXPLICIT_HANG_UP.test(text)) {
        scheduleAutoClose(700);
      } else if (EXPLICIT_SIGN_OFF.test(text)) {
        scheduleAutoClose(1_500);
      }
    } else if (source === 'model') {
      if (autoCloseTimer !== undefined) {
        scheduleAutoClose(350);
      } else if (activeToolCalls === 0 && MODEL_FAREWELL.test(text)) {
        scheduleAutoClose(350);
      }
    }
  };

  const startIdleWatchdog = () => {
    if (callStartedAt === null) callStartedAt = Date.now();
    lastActivityAt = Date.now();
    if (idleInterval !== undefined) return;
    idleInterval = window.setInterval(() => {
      if (closed || activeToolCalls > 0) return;
      if (Date.now() - lastActivityAt >= idleTimeoutMs) {
        sendCloseAndCleanup(250);
      }
    }, 1000);
  };

  pc.ontrack = (event) => {
    const stream = event.streams[0] ?? (event.track ? new MediaStream([event.track]) : null);
    if (stream) {
      audioEl.srcObject = stream;
      void audioEl.play().catch(() => {});
    }
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') {
      if (disconnectGraceTimer !== undefined) {
        window.clearTimeout(disconnectGraceTimer);
        disconnectGraceTimer = undefined;
      }
      return;
    }
    if (pc.connectionState === 'disconnected') {
      if (disconnectGraceTimer === undefined) {
        disconnectGraceTimer = window.setTimeout(() => {
          disconnectGraceTimer = undefined;
          if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
            cleanup();
          }
        }, WEBRTC_DISCONNECT_GRACE_MS);
      }
      return;
    }
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
      cleanup();
    }
  };

  dc.onopen = () => {
    if (!closed) {
      startIdleWatchdog();
      opts.onPhaseChange('live');
    }
  };

  dc.onclose = () => {
    cleanup();
  };

  const handleToolCall = async (callId: string, name: string, args: Record<string, unknown>) => {
    lastActivityAt = Date.now();
    if (name === 'end_call') {
      if (callId) {
        sendDc({
          type: 'response.item.create',
          event_id: makeEventId('tool_result'),
          item: { type: 'function_call_output', call_id: callId, output: JSON.stringify({ ok: true }) },
        });
      }
      scheduleAutoClose(1_200);
      return;
    }

    clearAutoClose();
    activeToolCalls += 1;
    let output: string;
    try {
      const res = await withTransientRetry(
        () =>
          api<unknown>('/v1/tools/call', {
            method: 'POST',
            body: JSON.stringify({
              toolName: name,
              input: args,
              callId,
              sessionId: interactionId,
            }),
          }),
        { maxAttempts: 3, baseDelayMs: 350 },
      );
      output = typeof res === 'string' ? res : JSON.stringify(res ?? { ok: true });
    } catch (err) {
      output = JSON.stringify({
        ok: false,
        error: err instanceof Error ? err.message : 'Tool execution failed',
      });
    } finally {
      activeToolCalls = Math.max(0, activeToolCalls - 1);
      lastActivityAt = Date.now();
    }

    if (!closed && callId) {
      sendDc({
        type: 'response.item.create',
        event_id: makeEventId('tool_result'),
        item: { type: 'function_call_output', call_id: callId, output },
      });
      sendDc({
        type: 'response.create',
        event_id: makeEventId('continue'),
      });
    }
  };

  dc.onmessage = (msgEvent) => {
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(String(msgEvent.data)) as Record<string, unknown>;
    } catch {
      return;
    }
    const type = typeof ev.type === 'string' ? ev.type : '';

    if (type === 'session.started' || type === 'session.created' || type === 'session.updated') {
      if (!closed) {
        startIdleWatchdog();
        opts.onPhaseChange('live');
      }
      return;
    }

    if (type === 'session.input_transcript.delta' || type === 'session.output_transcript.delta') {
      const delta = typeof ev.delta === 'string' ? ev.delta : '';
      if (delta) {
        lastActivityAt = Date.now();
        const source: 'user' | 'model' = type === 'session.input_transcript.delta' ? 'user' : 'model';
        const other: 'user' | 'model' = source === 'user' ? 'model' : 'user';
        if (source === 'user' && autoCloseTimer !== undefined) {
          clearAutoClose();
        }
        flushTranscriptTurn(other);
        const buf = transcriptBuffers[source];
        buf.text += delta;
        if (buf.timer !== undefined) window.clearTimeout(buf.timer);
        buf.timer = window.setTimeout(() => flushTranscriptTurn(source), 900);
      }
      return;
    }

    if (type === 'response.event' && ev.event && typeof ev.event === 'object') {
      lastActivityAt = Date.now();
      const nested = ev.event as Record<string, unknown>;
      if (nested.type === 'response.output_item.done' && nested.item && typeof nested.item === 'object') {
        const item = nested.item as Record<string, unknown>;
        if (item.type === 'function_call') {
          const callId = typeof item.call_id === 'string' ? item.call_id : '';
          const name = typeof item.name === 'string' ? item.name : '';
          let parsedArgs: Record<string, unknown> = {};
          if (typeof item.arguments === 'string' && item.arguments.trim()) {
            try {
              const parsed = JSON.parse(item.arguments) as unknown;
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                parsedArgs = parsed as Record<string, unknown>;
              }
            } catch {
              parsedArgs = {};
            }
          }
          if (name) void handleToolCall(callId, name, parsedArgs);
        }
      }
      return;
    }

    if (type === 'session.closed') {
      cleanup();
      return;
    }

    if (type === 'error') {
      const errObj = ev.error && typeof ev.error === 'object' ? (ev.error as Record<string, unknown>) : {};
      if (errObj.code === 'responses_validation_failed') return;
      const msg = typeof errObj.message === 'string' ? errObj.message : 'Voice session error';
      opts.onError?.(msg);
    }
  };

  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGathering(pc);

    const sdpOffer = pc.localDescription?.sdp || offer.sdp || '';
    if (!sdpOffer.trim()) {
      throw new Error('Could not create WebRTC offer.');
    }

    const grant = await withTransientRetry(
      () =>
        api<CloudLiveGrant>('/v1/live/interactions', {
          method: 'POST',
          body: JSON.stringify({
            model: 'gpt-live-1.2',
            sdpOffer,
            language: navigator.language,
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          }),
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
          const rtRes = await fetch('https://api.openai.com/v1/realtime/calls', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${grant.authToken}`,
              'Content-Type': 'application/sdp',
            },
            body: sdpOffer,
          });
          if (!rtRes.ok) {
            const err = new Error(`Could not connect to OpenAI Realtime (${rtRes.status}).`) as Error & { status?: number };
            err.status = rtRes.status;
            throw err;
          }
          return rtRes.text();
        },
        { maxAttempts: 2, baseDelayMs: 400 },
      );
    }

    if (!sdpAnswer.trim()) {
      throw new Error('Server did not return a WebRTC answer for voice call.');
    }

    await pc.setRemoteDescription({ type: 'answer', sdp: sdpAnswer });
  } catch (err) {
    cleanup();
    throw err;
  }

  return {
    setMuted(muted: boolean) {
      for (const track of mediaStream.getAudioTracks()) {
        track.enabled = !muted;
      }
    },
    async end() {
      if (closed) return;
      if (dc.readyState === 'open') {
        sendDc({ type: 'session.close' });
        await new Promise((r) => window.setTimeout(r, 250));
      }
      cleanup();
    },
  };
}
