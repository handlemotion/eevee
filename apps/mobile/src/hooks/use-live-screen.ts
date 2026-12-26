import { useEffect, useState } from 'react';
import { AppState } from 'react-native';
import { RTCIceCandidate, RTCPeerConnection, RTCSessionDescription } from 'react-native-webrtc';
import { API_URL, api } from '@/api/client';

/** From one request to the next, so a slow answer does not add to the wait. */
const FRAME_EVERY_MS = 250;
const MIN_PAUSE_MS = 50;
const RETRY_MS = 1_500;
const RTC_FALLBACK_MS = 5_000;

interface ScreenTicket {
  path: string;
  rtcPath?: string;
  iceServers?: Array<{ urls: string | string[]; username?: string; credential?: string }>;
  serverUrl?: string;
}

/** The last frame seen of each task, so an opened preview starts from it. */
const lastFrames = new Map<string, { version: string; frame: string }>();
const MAX_FRAMES = 6;

/**
 * Hardware-decoded WebRTC H.264 stream for iPhone (`RTCView` via `react-native-webrtc`).
 * Returns `streamUrl` while connected, or `null` when unavailable so `useLiveScreen` falls back to JPEG frames.
 */
export function useLiveScreenRtc(taskId: string, live: boolean): string | null {
  const [streamUrl, setStreamUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!live) {
      setStreamUrl(null);
      return;
    }

    let cancelled = false;
    let ws: WebSocket | null = null;
    let pc: RTCPeerConnection | null = null;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (fallbackTimer !== undefined) {
        clearTimeout(fallbackTimer);
        fallbackTimer = undefined;
      }
      try {
        ws?.close();
      } catch {}
      ws = null;
      try {
        pc?.close();
      } catch {}
      pc = null;
      if (!cancelled) setStreamUrl(null);
    };

    const start = async () => {
      if (AppState.currentState !== 'active') return;
      let ticket: ScreenTicket;
      try {
        ticket = await api<ScreenTicket>(`/v1/tasks/${encodeURIComponent(taskId)}/screen/ticket`, { method: 'POST' });
      } catch {
        return;
      }
      if (cancelled || !ticket.rtcPath) return;

      const base = (ticket.serverUrl || API_URL).replace(/^http/, 'ws').replace(/\/+$/, '');
      const wsUrl = `${base}${ticket.rtcPath}`;
      const iceServers =
        Array.isArray(ticket.iceServers) && ticket.iceServers.length > 0
          ? ticket.iceServers
          : [{ urls: 'stun:stun.cloudflare.com:3478' }];

      const peer = new RTCPeerConnection({ iceServers } as ConstructorParameters<typeof RTCPeerConnection>[0]);
      pc = peer;
      const socket = new WebSocket(wsUrl);
      ws = socket;

      let connected = false;
      fallbackTimer = setTimeout(() => {
        if (!connected) cleanup();
      }, RTC_FALLBACK_MS);

      peer.addTransceiver('video', { direction: 'recvonly' });

      const pcAny = peer as unknown as {
        ontrack: ((e: { streams?: Array<{ toURL?: () => string }> }) => void) | null;
        onicecandidate: ((e: { candidate?: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null } | null }) => void) | null;
        onconnectionstatechange: (() => void) | null;
        connectionState?: string;
      };

      pcAny.ontrack = (event) => {
        if (cancelled) return;
        const url = event.streams?.[0]?.toURL?.();
        if (url) {
          connected = true;
          if (fallbackTimer !== undefined) {
            clearTimeout(fallbackTimer);
            fallbackTimer = undefined;
          }
          setStreamUrl(url);
        }
      };

      pcAny.onicecandidate = (event) => {
        if (cancelled || !event.candidate || socket.readyState !== WebSocket.OPEN) return;
        socket.send(
          JSON.stringify({
            type: 'rtc-ice',
            candidate: {
              candidate: event.candidate.candidate,
              sdpMid: event.candidate.sdpMid ?? null,
              sdpMLineIndex: event.candidate.sdpMLineIndex ?? null,
            },
          }),
        );
      };

      pcAny.onconnectionstatechange = () => {
        if (pcAny.connectionState === 'failed' || pcAny.connectionState === 'closed' || pcAny.connectionState === 'disconnected') {
          cleanup();
        }
      };

      socket.onopen = () => {
        if (cancelled) return;
        void peer
          .createOffer({})
          .then((offer) => peer.setLocalDescription(offer).then(() => offer))
          .then((offer) => {
            if (cancelled || socket.readyState !== WebSocket.OPEN) return;
            socket.send(JSON.stringify({ type: 'rtc-offer', sdp: offer.sdp, iceServers }));
          })
          .catch(() => cleanup());
      };

      socket.onmessage = (event) => {
        if (cancelled || typeof event.data !== 'string') return;
        let msg: { type?: string; sdp?: string; candidate?: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null } };
        try {
          msg = JSON.parse(event.data) as typeof msg;
        } catch {
          return;
        }
        if (msg.type === 'rtc-unavailable') {
          cleanup();
        } else if (msg.type === 'rtc-answer' && msg.sdp) {
          void peer.setRemoteDescription(new RTCSessionDescription({ type: 'answer', sdp: msg.sdp })).catch(() => cleanup());
        } else if (msg.type === 'rtc-ice' && msg.candidate?.candidate) {
          void peer.addIceCandidate(new RTCIceCandidate(msg.candidate)).catch(() => {});
        }
      };

      socket.onerror = () => {
        if (!connected) cleanup();
      };
      socket.onclose = () => {
        if (!connected) cleanup();
      };
    };

    void start();
    return () => {
      cancelled = true;
      cleanup();
    };
  }, [taskId, live]);

  return streamUrl;
}

/** Eevee's Machine at work on a task, one frame after another while `live` (fallback when WebRTC is not active). */
export function useLiveScreen(taskId: string, live: boolean): string | null {
  const [, setVersion] = useState('');

  useEffect(() => {
    if (!live) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const next = async () => {
      const askedAt = Date.now();
      let wait = RETRY_MS;
      if (AppState.currentState === 'active') {
        try {
          const seen = lastFrames.get(taskId)?.version ?? '';
          const res = await api<{ version: string | null; frame?: string }>(
            `/v1/tasks/${encodeURIComponent(taskId)}/screen?seen=${encodeURIComponent(seen)}`,
            { signal: abort.signal },
          );
          if (abort.signal.aborted) return;
          if (res.version) wait = Math.max(MIN_PAUSE_MS, FRAME_EVERY_MS - (Date.now() - askedAt));
          if (res.version && res.frame) {
            lastFrames.delete(taskId);
            lastFrames.set(taskId, { version: res.version, frame: res.frame });
            for (const id of lastFrames.keys()) {
              if (lastFrames.size <= MAX_FRAMES) break;
              lastFrames.delete(id);
            }
            setVersion(res.version);
          }
        } catch {
          // Offline, or the task just stopped. Keep the frame and try again.
        }
      }
      if (!abort.signal.aborted) timer = setTimeout(() => void next(), wait);
    };
    void next();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [taskId, live]);

  return lastFrames.get(taskId)?.frame ?? null;
}

export function hasLastFrame(taskId: string): boolean {
  return lastFrames.has(taskId);
}
