import {
  CAPTURE_SCREEN_TOOL_NAME,
  DESKTOP_CONTEXT_LIMITS,
  GET_ACTIVE_WINDOW_TOOL_NAME,
  GET_CLIPBOARD_TOOL_NAME,
  MAX_SET_CLIPBOARD_CHARS,
  SET_CLIPBOARD_TOOL_NAME,
  type DesktopContext,
} from '@eevee/shared';
import type { ChatAttachment } from '../chat/types.js';
import type { ActiveWindowInfo } from './active-window.js';

/** The slice of Electron's `clipboard` module these helpers need (async since Electron 45). */
export interface ClipboardLike {
  readText(): Promise<string> | string;
  writeText(text: string): Promise<void> | void;
  has?(mimetype: string): Promise<boolean> | boolean;
}

export interface ClipboardSnapshot {
  text: string;
  truncated: boolean;
  charCount: number;
  hasImage: boolean;
}

export async function readClipboardSnapshot(
  clipboard: ClipboardLike,
  maxChars: number = DESKTOP_CONTEXT_LIMITS.clipboardText,
): Promise<ClipboardSnapshot> {
  let raw = '';
  try {
    raw = (await clipboard.readText()) ?? '';
  } catch {
    raw = '';
  }
  const normalized = raw.replace(/\r\n/g, '\n');
  let hasImage = false;
  if (!normalized.trim() && clipboard.has) {
    try {
      hasImage = await clipboard.has('image/png');
    } catch {
      hasImage = false;
    }
  }
  return {
    text: normalized.length > maxChars ? normalized.slice(0, maxChars) : normalized,
    truncated: normalized.length > maxChars,
    charCount: normalized.length,
    hasImage,
  };
}

export async function writeClipboardText(
  clipboard: ClipboardLike,
  text: unknown,
): Promise<{ ok: true; chars: number } | { ok: false; error: string }> {
  if (typeof text !== 'string' || text.length === 0) {
    return { ok: false, error: 'text is required' };
  }
  if (text.length > MAX_SET_CLIPBOARD_CHARS) {
    return { ok: false, error: `text is too long (max ${MAX_SET_CLIPBOARD_CHARS} characters)` };
  }
  try {
    await clipboard.writeText(text);
    return { ok: true, chars: text.length };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export interface DesktopIntent {
  /** The message refers to what the user copied. */
  clipboard: boolean;
  /** The message asks Eevee to look at the screen. */
  screen: boolean;
}

const CLIPBOARD_INTENT = /\b(clipboard|copied|pasted)\b/i;

const SCREEN_INTENT =
  /\b(?:look(?:ing)? at (?:this|that|it|my screen|the screen)|take a look|on (?:my|the) screen|see (?:this|that|my screen)|what am i (?:looking at|seeing)|fix (?:this|that|the) (?:error|bug|issue|warning|crash)|(?:this|that) (?:error|warning|crash|popup|dialog)|screenshot)\b|\bwhat(?:'s| is) (?:this|that)\s*\??\s*$/i;

/** Longer messages usually carry the pasted error or text themselves, so no screenshot is needed. */
const SCREEN_INTENT_MAX_CHARS = 160;

/** Cheap local check for whether a chat message needs the clipboard or a screenshot. */
export function detectDesktopIntent(text: string): DesktopIntent {
  const t = text.trim();
  if (!t) return { clipboard: false, screen: false };
  return {
    clipboard: CLIPBOARD_INTENT.test(t),
    screen: t.length <= SCREEN_INTENT_MAX_CHARS && SCREEN_INTENT.test(t),
  };
}

/** Builds the payload sent with a chat turn or call start. Clipboard text only when asked for. */
export function buildDesktopContext(input: {
  window?: ActiveWindowInfo | null;
  clipboard?: ClipboardSnapshot | null;
  capabilities?: string[];
}): DesktopContext | undefined {
  const ctx: DesktopContext = {};
  const w = input.window;
  if (w?.app) ctx.app = w.app.slice(0, DESKTOP_CONTEXT_LIMITS.app);
  if (w?.windowTitle) ctx.windowTitle = w.windowTitle.slice(0, DESKTOP_CONTEXT_LIMITS.windowTitle);
  if (w?.url) ctx.url = w.url.slice(0, DESKTOP_CONTEXT_LIMITS.url);
  if (w?.sampledAt) ctx.capturedAt = w.sampledAt;
  if (input.clipboard && input.clipboard.text.trim()) {
    ctx.clipboardText = input.clipboard.text;
    if (input.clipboard.truncated) ctx.clipboardTruncated = true;
  }
  if (input.capabilities && input.capabilities.length > 0) ctx.capabilities = [...input.capabilities];
  return Object.keys(ctx).length > 0 ? ctx : undefined;
}

export const SCREEN_DESCRIBE_PROMPT =
  'You are looking at a screenshot of the user\'s computer screen, taken because they asked you to look. ' +
  'Answer their request from what is visible. Quote exact error text, file names, and numbers you can read. ' +
  'If the request is vague, describe what matters on screen in a few sentences. Plain text, no markdown.';

/** Gemini `generateContent` request asking a vision model about one screenshot. */
export function buildScreenDescriptionRequest(
  image: { mimeType: string; dataBase64: string },
  question?: string,
): { contents: unknown[]; systemInstruction: unknown } {
  const ask = question?.trim() ? question.trim() : 'What is on my screen?';
  return {
    systemInstruction: { parts: [{ text: SCREEN_DESCRIBE_PROMPT }] },
    contents: [
      {
        role: 'user',
        parts: [{ text: ask }, { inlineData: { mimeType: image.mimeType, data: image.dataBase64 } }],
      },
    ],
  };
}

/** Joins the text parts of a Gemini `generateContent` response. */
export function extractGeminiText(response: unknown): string {
  if (!response || typeof response !== 'object') return '';
  const candidates = (response as { candidates?: unknown }).candidates;
  if (!Array.isArray(candidates)) return '';
  const parts = (candidates[0] as { content?: { parts?: unknown } } | undefined)?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((p): p is { text: string; thought?: boolean } => typeof (p as { text?: unknown })?.text === 'string')
    .filter((p) => p.thought !== true)
    .map((p) => p.text)
    .join('')
    .trim();
}

export interface DesktopToolDeps {
  clipboard: ClipboardLike;
  getActiveWindow: () => Promise<ActiveWindowInfo | null>;
  captureScreen: () => Promise<ChatAttachment | null>;
  describeScreen: (image: ChatAttachment, question?: string) => Promise<string>;
}

export interface DesktopToolResult {
  isError: boolean;
  result: Record<string, unknown>;
}

/** Runs one of the instant local tools (get/set clipboard, active window, on-demand screen look). */
export async function executeDesktopLocalTool(
  name: string,
  args: Record<string, unknown>,
  deps: DesktopToolDeps,
): Promise<DesktopToolResult | null> {
  switch (name) {
    case GET_CLIPBOARD_TOOL_NAME: {
      const snap = await readClipboardSnapshot(deps.clipboard);
      if (!snap.text.trim()) {
        return {
          isError: false,
          result: { empty: true, hasImage: snap.hasImage, note: snap.hasImage ? 'The clipboard holds an image, not text.' : 'The clipboard is empty.' },
        };
      }
      return {
        isError: false,
        result: { text: snap.text, truncated: snap.truncated, charCount: snap.charCount },
      };
    }
    case SET_CLIPBOARD_TOOL_NAME: {
      const res = await writeClipboardText(deps.clipboard, args.text);
      return res.ok
        ? { isError: false, result: { ok: true, chars: res.chars } }
        : { isError: true, result: { error: res.error } };
    }
    case GET_ACTIVE_WINDOW_TOOL_NAME: {
      const info = await deps.getActiveWindow();
      if (!info) return { isError: false, result: { unknown: true, note: 'Could not tell which app is in front.' } };
      return {
        isError: false,
        result: {
          app: info.app,
          ...(info.windowTitle ? { windowTitle: info.windowTitle } : {}),
          ...(info.url ? { url: info.url } : {}),
        },
      };
    }
    case CAPTURE_SCREEN_TOOL_NAME: {
      const shot = await deps.captureScreen();
      if (!shot) {
        return {
          isError: true,
          result: { error: 'Could not capture the screen. Screen Recording permission may be off for Eevee.' },
        };
      }
      const question = typeof args.question === 'string' ? args.question : undefined;
      try {
        const description = await deps.describeScreen(shot, question);
        return description
          ? { isError: false, result: { description } }
          : { isError: true, result: { error: 'Could not read the screenshot.' } };
      } catch (error) {
        return { isError: true, result: { error: error instanceof Error ? error.message : String(error) } };
      }
    }
    default:
      return null;
  }
}
