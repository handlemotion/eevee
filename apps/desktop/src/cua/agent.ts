import { LIVE_INTERACTIONS_API_BASE } from '@eevee/shared';
import {
  CuaMcpSession,
  type CuaGeminiFunctionDeclaration,
  type CuaMcpSessionLike,
} from './driver.js';

/** Fast, high-OSWorld (74.0% OSWorld-Verified, ~350 tok/s, $0.30/$2.50) default for desktop GUI loops. */
export const DEFAULT_CUA_AGENT_MODEL = 'gemini-3.5-flash-lite';
/** Stronger escalation model when the fast desktop model hits repeated tool errors. */
export const ESCALATION_CUA_AGENT_MODEL = 'gemini-helium';
export const DEFAULT_CUA_MAX_STEPS = 25;
export const DEFAULT_CUA_TIMEOUT_MS = 300_000;
export const MAX_RETAINED_SCREENSHOTS = 2;
const EPOCH_SCREENSHOT_COMPACT_TRIGGER = MAX_RETAINED_SCREENSHOTS + 2;

export const CUA_AGENT_SYSTEM_INSTRUCTION = [
  'You are Eevee\'s desktop computer-use agent operating the user\'s computer through Cua Driver (MCP).',
  'Follow a crisp perceive-act-verify loop:',
  '1. Inspect first using list_apps, list_windows, get_window_state, or get_desktop_state before acting.',
  '2. Prefer accessibility element_token actions and run_steps for multi-step UI sequences. Work in the background without stealing focus when the app supports it.',
  '3. Verify the outcome on screen or in the accessibility tree before declaring success.',
  '4. When finished, reply with a concise 1 to 3 sentence plain-language summary of what you did and verified (suitable for voice readback or chat). No markdown walls.',
  '5. If macOS Accessibility or Screen Recording permissions are missing, stop immediately and tell the user clearly to grant them in System Settings (or via `cua-driver permissions grant`).',
  '6. Never complete irreversible purchases, financial transfers, sending external emails/messages, or permanent deletions unless the user\'s task explicitly confirms the exact action and amount/recipient.',
].join('\n');

export interface GeminiContentPart {
  text?: string;
  inlineData?: { mimeType: string; data: string };
  functionCall?: { name: string; args?: Record<string, unknown>; id?: string };
  functionResponse?: { name: string; response: Record<string, unknown>; id?: string };
  [key: string]: unknown;
}

export interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiContentPart[];
}

export interface CuaAgentTurnRequest {
  model: string;
  systemInstruction: { parts: Array<{ text: string }> };
  contents: GeminiContent[];
  tools: Array<{ functionDeclarations: CuaGeminiFunctionDeclaration[] }>;
  generationConfig?: Record<string, unknown>;
}

export interface CuaAgentTurnResponse {
  candidates?: Array<{
    content?: { role?: string; parts?: GeminiContentPart[] };
    finishReason?: string;
  }>;
  error?: { message?: string };
}

export interface CuaAgentTurnProvider {
  generateTurn(request: CuaAgentTurnRequest, signal?: AbortSignal): Promise<CuaAgentTurnResponse>;
}

/** Direct Gemini REST provider using a local Keychain API key. */
export function createDirectGeminiTurnProvider(
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): CuaAgentTurnProvider {
  const key = apiKey.trim();
  return {
    async generateTurn(request, signal) {
      const response = await fetchImpl(
        `${LIVE_INTERACTIONS_API_BASE}/models/${encodeURIComponent(request.model)}:generateContent`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-goog-api-key': key,
          },
          body: JSON.stringify({
            systemInstruction: request.systemInstruction,
            contents: request.contents,
            tools: request.tools,
            ...(request.generationConfig ? { generationConfig: request.generationConfig } : {}),
          }),
          ...(signal ? { signal } : {}),
        },
      );
      const rawText = await response.text().catch(() => '');
      if (!response.ok) {
        let message = rawText.slice(0, 300) || `HTTP ${response.status}`;
        try {
          const parsed = JSON.parse(rawText) as { error?: { message?: string } };
          if (parsed.error?.message) message = parsed.error.message;
        } catch {
          // keep snippet
        }
        throw new Error(`Gemini agent request failed (${response.status}): ${message}`);
      }
      return (rawText.trim() ? JSON.parse(rawText) : {}) as CuaAgentTurnResponse;
    },
  };
}

/**
 * Keeps at most `maxScreenshots` most recent `inlineData` image parts across
 * conversation history so token usage and latency stay bounded in long GUI loops.
 */
export function pruneOlderScreenshots(
  contents: GeminiContent[],
  maxScreenshots = MAX_RETAINED_SCREENSHOTS,
): GeminiContent[] {
  const imageLocations: Array<{ turnIdx: number; partIdx: number }> = [];
  for (let t = 0; t < contents.length; t++) {
    const parts = contents[t]?.parts ?? [];
    for (let p = 0; p < parts.length; p++) {
      if (parts[p]?.inlineData) {
        imageLocations.push({ turnIdx: t, partIdx: p });
      }
    }
  }
  if (imageLocations.length <= maxScreenshots) {
    return contents;
  }

  const toPrune = imageLocations.slice(0, imageLocations.length - maxScreenshots);
  const pruneSet = new Set(toPrune.map((loc) => `${loc.turnIdx}:${loc.partIdx}`));

  return contents.map((turn, t) => ({
    ...turn,
    parts: turn.parts.map((part, p) =>
      pruneSet.has(`${t}:${p}`) ? { text: '[Earlier screenshot omitted]' } : part,
    ),
  }));
}

export interface CuaAgentProgressEvent {
  step: number;
  tool?: string;
  detail: string;
}

export interface CuaDesktopAgentRunInput {
  task: string;
  model?: string;
  maxSteps?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (event: CuaAgentProgressEvent) => void;
}

export interface CuaDesktopAgentResult {
  ok: boolean;
  summary: string;
  logs: string[];
  stepsUsed: number;
  error?: string;
}

export interface CuaDesktopAgentOptions {
  provider: CuaAgentTurnProvider;
  createSession?: () => CuaMcpSessionLike;
}

function summarizeArgs(args: Record<string, unknown> | undefined): string {
  if (!args || Object.keys(args).length === 0) return '';
  try {
    const str = JSON.stringify(args);
    return str.length > 140 ? `${str.slice(0, 140)}…` : str;
  } catch {
    return '';
  }
}

export class CuaDesktopAgent {
  private readonly createSession: () => CuaMcpSessionLike;

  constructor(private readonly options: CuaDesktopAgentOptions) {
    this.createSession = options.createSession ?? (() => new CuaMcpSession());
  }

  async run(input: CuaDesktopAgentRunInput): Promise<CuaDesktopAgentResult> {
    const task = input.task.trim();
    if (!task) {
      return { ok: false, summary: '', logs: [], stepsUsed: 0, error: 'Task description is empty.' };
    }

    const maxSteps = Math.max(1, Math.min(input.maxSteps ?? DEFAULT_CUA_MAX_STEPS, 60));
    const timeoutMs = Math.max(5_000, input.timeoutMs ?? DEFAULT_CUA_TIMEOUT_MS);
    const logs: string[] = [];

    const internalAbort = new AbortController();
    const onExternalAbort = () => internalAbort.abort(input.signal?.reason ?? new Error('Cancelled'));
    if (input.signal) {
      if (input.signal.aborted) {
        return { ok: false, summary: '', logs, stepsUsed: 0, error: 'Task cancelled.' };
      }
      input.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const timeoutTimer = setTimeout(() => {
      internalAbort.abort(new Error(`Desktop task timed out after ${Math.round(timeoutMs / 1000)}s.`));
    }, timeoutMs);
    timeoutTimer.unref?.();

    const session = this.createSession();
    let stepsUsed = 0;

    try {
      await session.connect();
      const { declarations } = session.getTools();
      if (declarations.length === 0) {
        return {
          ok: false,
          summary: '',
          logs,
          stepsUsed: 0,
          error: 'Cua Driver did not expose any tools.',
        };
      }

      let contents: GeminiContent[] = [
        {
          role: 'user',
          parts: [{ text: task }],
        },
      ];

      const systemInstruction = {
        parts: [{ text: CUA_AGENT_SYSTEM_INSTRUCTION }],
      };

      const baseModel = input.model?.trim() || DEFAULT_CUA_AGENT_MODEL;
      const canEscalate = !input.model?.trim() && baseModel !== ESCALATION_CUA_AGENT_MODEL;
      let consecutiveErrors = 0;

      for (let step = 1; step <= maxSteps; step++) {
        if (internalAbort.signal.aborted) {
          const reason = internalAbort.signal.reason;
          return {
            ok: false,
            summary: '',
            logs,
            stepsUsed,
            error: reason instanceof Error ? reason.message : 'Task cancelled.',
          };
        }

        stepsUsed = step;
        // Cache-preserving epoch compaction: keep `contents` append-only between compaction epochs
        // so Gemini's implicit KV cache stays hot, compacting older screenshots in batches.
        let screenshotCount = 0;
        for (const turn of contents) {
          for (const part of turn.parts) {
            if (part?.inlineData) screenshotCount += 1;
          }
        }
        if (screenshotCount >= EPOCH_SCREENSHOT_COMPACT_TRIGGER) {
          contents = pruneOlderScreenshots(contents, MAX_RETAINED_SCREENSHOTS);
        }

        const escalateThisStep = canEscalate && consecutiveErrors >= 2;
        const stepModel = escalateThisStep ? ESCALATION_CUA_AGENT_MODEL : baseModel;
        const stepModelLower = stepModel.toLowerCase();
        const supportsThinkingLevel = stepModelLower.includes('helium') || stepModelLower.startsWith('gemini-3');
        const generationConfig = supportsThinkingLevel
          ? { thinkingConfig: { thinkingLevel: escalateThisStep ? 'medium' : 'low' } }
          : undefined;

        const turn = await this.options.provider.generateTurn(
          {
            model: stepModel,
            systemInstruction,
            contents,
            tools: [{ functionDeclarations: declarations }],
            ...(generationConfig ? { generationConfig } : {}),
          },
          internalAbort.signal,
        );

        const candidateContent = turn.candidates?.[0]?.content;
        const modelParts = Array.isArray(candidateContent?.parts) ? candidateContent.parts : [];
        if (modelParts.length === 0) {
          const errMsg = turn.error?.message || 'Model returned an empty response.';
          return { ok: false, summary: '', logs, stepsUsed, error: errMsg };
        }

        contents = [
          ...contents,
          { role: 'model', parts: modelParts },
        ];

        const functionCalls = modelParts
          .map((p) => p.functionCall)
          .filter((fc): fc is { name: string; args?: Record<string, unknown>; id?: string } =>
            Boolean(fc && typeof fc.name === 'string' && fc.name.trim() !== ''),
          );

        if (functionCalls.length === 0) {
          const textSummary = modelParts
            .map((p) => (typeof p.text === 'string' ? p.text : ''))
            .join('\n')
            .trim();
          const finalSummary = textSummary || 'Completed the desktop task.';
          input.onProgress?.({ step, detail: finalSummary });
          return {
            ok: true,
            summary: finalSummary,
            logs,
            stepsUsed,
          };
        }

        const responseParts: GeminiContentPart[] = [];
        const screenshotParts: GeminiContentPart[] = [];
        let stepHadError = false;

        for (const call of functionCalls) {
          if (internalAbort.signal.aborted) {
            const reason = internalAbort.signal.reason;
            return {
              ok: false,
              summary: '',
              logs,
              stepsUsed,
              error: reason instanceof Error ? reason.message : 'Task cancelled.',
            };
          }

          const args = call.args && typeof call.args === 'object' ? call.args : {};
          const detail = `[${step}] ${call.name}(${summarizeArgs(args)})`;
          logs.push(detail);
          input.onProgress?.({ step, tool: call.name, detail });

          try {
            const result = await session.callTool(call.name, args, { signal: internalAbort.signal });
            if (result.isError) stepHadError = true;
            responseParts.push({
              functionResponse: {
                name: call.name,
                ...(call.id ? { id: call.id } : {}),
                response: {
                  isError: result.isError,
                  output: result.text,
                  imageCount: result.images.length,
                },
              },
            });
            for (let i = 0; i < result.images.length; i++) {
              const img = result.images[i]!;
              screenshotParts.push({
                text: `Screenshot ${i + 1} from ${call.name}:`,
              });
              screenshotParts.push({
                inlineData: {
                  mimeType: img.mimeType,
                  data: img.dataBase64,
                },
              });
            }
          } catch (err) {
            stepHadError = true;
            const errMsg = err instanceof Error ? err.message : String(err);
            logs.push(`[${step}] ${call.name} error: ${errMsg}`);
            responseParts.push({
              functionResponse: {
                name: call.name,
                ...(call.id ? { id: call.id } : {}),
                response: {
                  isError: true,
                  error: errMsg,
                },
              },
            });
          }
        }

        consecutiveErrors = stepHadError ? consecutiveErrors + 1 : 0;

        contents = [
          ...contents,
          {
            role: 'user',
            parts: [...responseParts, ...screenshotParts],
          },
        ];
      }

      return {
        ok: false,
        summary: '',
        logs,
        stepsUsed,
        error: `Desktop task reached the maximum of ${maxSteps} steps without completing.`,
      };
    } catch (err) {
      return {
        ok: false,
        summary: '',
        logs,
        stepsUsed,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timeoutTimer);
      if (input.signal) {
        input.signal.removeEventListener('abort', onExternalAbort);
      }
      await session.close().catch(() => undefined);
    }
  }
}
