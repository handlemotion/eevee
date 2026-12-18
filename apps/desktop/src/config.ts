/**
 * Desktop configuration. Read from the environment only.
 * The renderer never sees a secret: it gets the backend URL, nothing more.
 */
export interface DesktopConfig {
  backendUrl: string;
  wakeModelPath: string;
  wakeThreshold: number;
  idleTimeoutMs: number;
  thinkingLevel: 'low' | 'medium' | 'high';
  /**
   * Live WebRTC endpoint. TODO(verify): point this at the current
   * gemini-live-duplex-1 WebRTC entry point. Without it the session refuses to
   * connect instead of failing in a confusing way mid-conversation.
   */
  liveEndpoint: string | undefined;
}

function str(value: string | undefined, fallback: string): string {
  return value === undefined || value.trim() === '' ? fallback : value.trim();
}

function num(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function loadDesktopConfig(env: NodeJS.ProcessEnv = process.env): DesktopConfig {
  const level = str(env.GRANOLA_THINKING_LEVEL, 'medium');
  const thinkingLevel = level === 'low' || level === 'high' ? level : 'medium';
  const endpoint = env.GRANOLA_LIVE_ENDPOINT?.trim();
  return {
    backendUrl: str(env.GRANOLA_BACKEND_URL, 'http://127.0.0.1:8787'),
    wakeModelPath: str(env.GRANOLA_WAKE_MODEL_PATH, './models/hey_granola.onnx'),
    wakeThreshold: num(env.GRANOLA_WAKE_THRESHOLD, 0.5),
    idleTimeoutMs: num(env.GRANOLA_IDLE_TIMEOUT_MS, 25_000),
    thinkingLevel,
    liveEndpoint: endpoint === undefined || endpoint === '' ? undefined : endpoint,
  };
}
