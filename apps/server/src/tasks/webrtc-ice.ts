import type { Env } from '../env.js';

export interface WebRtcIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

const DEFAULT_STUN: WebRtcIceServer[] = [{ urls: 'stun:stun.cloudflare.com:3478' }];

/**
 * Resolves ICE servers for Eevee's Machine WebRTC live screen.
 * Always includes Cloudflare's free STUN server; when Cloudflare Calls TURN credentials are
 * configured (`CLOUDFLARE_TURN_TOKEN_ID` + `CLOUDFLARE_TURN_API_TOKEN`), mints short-lived
 * TURN credentials so cellular / strict-NAT networks connect reliably too.
 */
export async function resolveWebRtcIceServers(env: Env): Promise<WebRtcIceServer[]> {
  const tokenId = env.CLOUDFLARE_TURN_TOKEN_ID?.trim();
  const apiToken = env.CLOUDFLARE_TURN_API_TOKEN?.trim();
  if (!tokenId || !apiToken) return DEFAULT_STUN;

  try {
    const res = await globalThis.fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(tokenId)}/credentials/generate-ice-servers`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ ttl: 3600 }),
      },
    );
    if (!res.ok) return DEFAULT_STUN;
    const data = (await res.json().catch(() => ({}))) as { iceServers?: WebRtcIceServer[] };
    if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
      return data.iceServers;
    }
  } catch {
    // Fall back cleanly to STUN.
  }
  return DEFAULT_STUN;
}
