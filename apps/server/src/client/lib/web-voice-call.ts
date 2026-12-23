import { TV_CONTROL_LIVE_TOOL, TV_CONTROL_TOOL_NAME } from '@eevee/shared';
import { api } from '../api.js';
import { controlLocalTv, getLocalBridgeStatus, type LocalBridgeStatus } from '../local-tv.js';

export type WebVoicePhase = 'idle' | 'connecting' | 'live';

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
 * cloud tool execution (`/v1/tools/call`) + `end_call`.
 */
export async function startWebVoiceCall(opts: {
  onPhaseChange: (phase: WebVoicePhase) => void;
  onError?: (message: string) => void;
}): Promise<WebVoiceCallHandle> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('Microphone access is not available in this browser.');
  }

  opts.onPhaseChange('connecting');

  // Probe the local desktop bridge in parallel with mic access so LAN TV control works from web voice with zero added latency.
  const localBridgePromise: Promise<LocalBridgeStatus> = getLocalBridgeStatus(undefined, 700).catch(() => ({
    reachable: false,
    port: null,
  }));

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

  let closed = false;
  let interactionId = `web_${Date.now()}`;
  let localBridgePort: number | null = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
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
  };

  pc.ontrack = (event) => {
    const stream = event.streams[0] ?? (event.track ? new MediaStream([event.track]) : null);
    if (stream) {
      audioEl.srcObject = stream;
      void audioEl.play().catch(() => {});
    }
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
      cleanup();
    }
  };

  for (const track of mediaStream.getTracks()) {
    pc.addTrack(track, mediaStream);
  }

  const dc = pc.createDataChannel('oai-events');
  const sendDc = (payload: Record<string, unknown>) => {
    if (dc.readyState === 'open') {
      dc.send(JSON.stringify(payload));
    }
  };

  dc.onopen = () => {
    if (!closed) opts.onPhaseChange('live');
  };

  dc.onclose = () => {
    cleanup();
  };

  const handleToolCall = async (callId: string, name: string, args: Record<string, unknown>) => {
    if (name === 'end_call') {
      if (callId) {
        sendDc({
          type: 'response.item.create',
          event_id: makeEventId('tool_result'),
          item: { type: 'function_call_output', call_id: callId, output: JSON.stringify({ ok: true }) },
        });
      }
      window.setTimeout(() => {
        if (!closed) {
          sendDc({ type: 'session.close' });
          window.setTimeout(cleanup, 350);
        }
      }, 1200);
      return;
    }

    let output: string;
    try {
      if (name === TV_CONTROL_TOOL_NAME && localBridgePort !== null) {
        const res = await controlLocalTv(localBridgePort, args);
        output = JSON.stringify(res);
      } else {
        const res = await api<unknown>('/v1/tools/call', {
          method: 'POST',
          body: JSON.stringify({
            toolName: name,
            input: args,
            callId,
            sessionId: interactionId,
          }),
        });
        output = typeof res === 'string' ? res : JSON.stringify(res ?? { ok: true });
      }
    } catch (err) {
      output = JSON.stringify({
        ok: false,
        error: err instanceof Error ? err.message : 'Tool execution failed',
      });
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
      if (!closed) opts.onPhaseChange('live');
      return;
    }

    if (type === 'response.event' && ev.event && typeof ev.event === 'object') {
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
    const [, localBridge] = await Promise.all([waitForIceGathering(pc), localBridgePromise]);
    const hasLocalTv = Boolean(localBridge.reachable && localBridge.port !== null && localBridge.tv?.configured);
    if (hasLocalTv) {
      localBridgePort = localBridge.port;
    }

    const sdpOffer = pc.localDescription?.sdp || offer.sdp || '';
    if (!sdpOffer.trim()) {
      throw new Error('Could not create WebRTC offer.');
    }

    const grant = await api<CloudLiveGrant>('/v1/live/interactions', {
      method: 'POST',
      body: JSON.stringify({
        model: 'gpt-live-1.2',
        sdpOffer,
        language: navigator.language,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        ...(hasLocalTv
          ? {
              tools: [TV_CONTROL_LIVE_TOOL],
              desktopContext: { capabilities: ['tv_control'] },
            }
          : {}),
      }),
    });

    if (grant.interactionId) {
      interactionId = grant.interactionId;
    }

    let sdpAnswer = grant.sdpAnswer ?? '';
    if (!sdpAnswer && grant.protocol === 'openai-realtime' && grant.authToken) {
      const rtRes = await fetch('https://api.openai.com/v1/realtime/calls', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${grant.authToken}`,
          'Content-Type': 'application/sdp',
        },
        body: sdpOffer,
      });
      if (!rtRes.ok) {
        throw new Error(`Could not connect to OpenAI Realtime (${rtRes.status}).`);
      }
      sdpAnswer = await rtRes.text();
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
