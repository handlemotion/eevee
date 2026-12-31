/**
 * Context compaction, prompt-cache preservation, doom-loop detection, and dynamic step-level
 * model routing for Eevee's hosted task engine.
 *
 * Key cost & speed optimizations:
 * 1. Bounded single tool outputs (`truncateToolText`).
 * 2. **Cache-Preserving Epoch Compaction (`EpochContextCompactor`)**:
 *    Naive per-step sliding-window compaction mutates an earlier message on EVERY step,
 *    invalidating the LLM provider's KV prefix cache (20x more expensive on `gpt-6.1-terra`
 *    and much higher TTFT!). Instead, `EpochContextCompactor` keeps history strictly
 *    **append-only** between compaction epochs and only compacts when uncompacted tool text
 *    or images exceed a budget—then freezes that compacted prefix so all subsequent steps
 *    hit 85–95% KV cache!
 * 3. **Explicit OpenAI Prompt Cache Breakpoints (`withOpenAiHistoryCacheBreakpoint`)**:
 *    Marks the stable history boundary for OpenAI `prompt_cache_options: { mode: 'explicit' }`
 *    so repeated multi-step prefixes read at $0.05/1M instead of $1.00–$1.25/1M.
 * 4. **Doom-Loop Detection (`DoomLoopDetector`)**:
 *    Catches repeated identical tool calls (even when `ok: true`) so the engine injects a
 *    steering nudge or escalates immediately instead of burning 5–15 wasted steps.
 */

import type { ModelMessage } from 'ai';

export const MAX_TOOL_OUTPUT_CHARS = 24_000;
export const STALE_TOOL_RESULT_CHAR_THRESHOLD = 1_600;
export const EPOCH_COMPACTION_CHAR_BUDGET = 64_000;
export const EPOCH_COMPACTION_MAX_UNCOMPACTED_TOOLS = 10;
export const EPOCH_COMPACTION_MAX_UNCOMPACTED_IMAGES = 3;

const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;

/**
 * Strips ANSI color/cursor escape sequences and collapses `\r`-overwritten terminal
 * progress bar lines (from npm/pnpm/curl/pytest) to cut bash output tokens by 20–40%.
 */
export function stripTerminalNoise(text: string): string {
  if (!text) return text;
  let cleaned = text.replace(ANSI_ESCAPE_RE, '');
  if (cleaned.includes('\r')) {
    cleaned = cleaned
      .split('\n')
      .map((line) => {
        if (!line.includes('\r')) return line;
        const parts = line.split('\r');
        // Keep the last non-empty overwrite on this line (e.g. final 100% progress line).
        for (let i = parts.length - 1; i >= 0; i--) {
          if (parts[i]!.length > 0) return parts[i]!;
        }
        return '';
      })
      .join('\n');
  }
  return cleaned;
}

/** Truncates an individual tool output string keeping head + tail so errors & final lines stay visible. */
export function truncateToolText(text: string, maxChars = MAX_TOOL_OUTPUT_CHARS): string {
  if (text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.65);
  const tail = maxChars - head - 80;
  return `${text.slice(0, head)}\n\n...[truncated ${text.length - maxChars} chars]...\n\n${text.slice(-Math.max(0, tail))}`;
}

function summarizeBulkyToolResult(toolName: string, rawText: string): string {
  const urlMatch = /Page URL:\s*(\S+)/i.exec(rawText) ?? /https?:\/\/[^\s"'<>)]+/i.exec(rawText);
  const titleMatch = /Page Title:\s*([^\n]+)/i.exec(rawText);
  const hint = [titleMatch?.[1]?.trim(), urlMatch?.[1] ?? urlMatch?.[0]].filter(Boolean).join(' — ');
  if (/snapshot|browser/i.test(toolName)) {
    return `[Earlier ${toolName} output (${rawText.length} chars)${hint ? ` for ${hint}` : ''} omitted to save context; re-snapshot if needed.]`;
  }
  return `[Earlier ${toolName} output (${rawText.length} chars) omitted: ${rawText.slice(0, 180).replace(/\s+/g, ' ').trim()}…]`;
}

function isMediaPart(p: Record<string, unknown>): boolean {
  return (
    p.type === 'media' ||
    p.type === 'image-data' ||
    p.type === 'file-data' ||
    p.type === 'file' ||
    p.type === 'image-url' ||
    p.type === 'image'
  );
}

function compactToolOutputValue(toolName: string, output: unknown): unknown {
  if (!output || typeof output !== 'object') {
    if (typeof output === 'string' && output.length > STALE_TOOL_RESULT_CHAR_THRESHOLD) {
      return summarizeBulkyToolResult(toolName, output);
    }
    return output;
  }

  const rec = output as Record<string, unknown>;
  // AI SDK ToolResultOutput shapes: { type: 'text', value }, { type: 'json', value }, { type: 'content', value: [...] }
  if (rec.type === 'text' && typeof rec.value === 'string') {
    if (rec.value.length > STALE_TOOL_RESULT_CHAR_THRESHOLD) {
      return { type: 'text', value: summarizeBulkyToolResult(toolName, rec.value) };
    }
    return output;
  }

  if (rec.type === 'json') {
    const serialized = JSON.stringify(rec.value ?? '');
    if (serialized.length > STALE_TOOL_RESULT_CHAR_THRESHOLD) {
      return { type: 'text', value: summarizeBulkyToolResult(toolName, serialized) };
    }
    return output;
  }

  if (rec.type === 'content' && Array.isArray(rec.value)) {
    const nextParts: unknown[] = [];
    for (const part of rec.value) {
      if (!part || typeof part !== 'object') continue;
      const p = part as Record<string, unknown>;
      if (isMediaPart(p)) {
        nextParts.push({
          type: 'text',
          text: `[Earlier image/media from ${toolName} omitted to save context.]`,
        });
      } else if (p.type === 'text' && typeof p.text === 'string' && p.text.length > STALE_TOOL_RESULT_CHAR_THRESHOLD) {
        nextParts.push({
          type: 'text',
          text: summarizeBulkyToolResult(toolName, p.text),
        });
      } else {
        nextParts.push(part);
      }
    }
    return { type: 'content', value: nextParts };
  }

  // Raw MCP CallToolResult or plain JSON object inside tool output
  const serialized = JSON.stringify(output);
  if (serialized.length > STALE_TOOL_RESULT_CHAR_THRESHOLD) {
    return summarizeBulkyToolResult(toolName, serialized);
  }
  return output;
}

function compactSingleToolMessage(msg: ModelMessage): ModelMessage {
  if (msg.role !== 'tool' || !Array.isArray(msg.content)) return msg;
  const compactedParts = msg.content.map((part) => {
    if (!part || typeof part !== 'object' || part.type !== 'tool-result') return part;
    const rec = part as unknown as Record<string, unknown>;
    const toolName = typeof rec.toolName === 'string' ? rec.toolName : 'tool';
    return {
      ...rec,
      output: compactToolOutputValue(toolName, rec.output),
    };
  });
  return {
    ...msg,
    content: compactedParts as typeof msg.content,
  };
}

function measureToolMessage(msg: ModelMessage): { chars: number; images: number } {
  if (msg.role !== 'tool' || !Array.isArray(msg.content)) return { chars: 0, images: 0 };
  let chars = 0;
  let images = 0;
  for (const part of msg.content) {
    if (!part || typeof part !== 'object' || part.type !== 'tool-result') continue;
    const out = (part as unknown as { output?: unknown }).output;
    if (typeof out === 'string') {
      chars += out.length;
    } else if (out && typeof out === 'object') {
      const rec = out as Record<string, unknown>;
      if (rec.type === 'text' && typeof rec.value === 'string') {
        chars += rec.value.length;
      } else if (rec.type === 'json') {
        chars += JSON.stringify(rec.value ?? '').length;
      } else if (rec.type === 'content' && Array.isArray(rec.value)) {
        for (const item of rec.value) {
          if (!item || typeof item !== 'object') continue;
          const p = item as Record<string, unknown>;
          if (isMediaPart(p)) {
            images += 1;
            chars += 6_000;
          } else if (p.type === 'text' && typeof p.text === 'string') {
            chars += p.text.length;
          }
        }
      } else {
        chars += JSON.stringify(out).length;
      }
    }
  }
  return { chars, images };
}

/**
 * Compacts older tool-result messages in `messages` while keeping the last `keepRecentToolMessages`
 * tool messages (default 2) completely intact. Preserves valid tool_call/tool_result structure
 * and never mutates the input array in place.
 */
export function compactMessagesForStep(
  messages: readonly ModelMessage[],
  opts: { keepRecentToolMessages?: number } = {},
): ModelMessage[] {
  const keepRecent = Math.max(1, opts.keepRecentToolMessages ?? 2);
  const toolIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === 'tool') toolIndices.push(i);
  }
  if (toolIndices.length <= keepRecent) {
    return [...messages];
  }
  const cutoffIdx = toolIndices[toolIndices.length - keepRecent]!;

  return messages.map((msg, idx): ModelMessage => {
    if (msg.role !== 'tool' || idx >= cutoffIdx) {
      return msg;
    }
    return compactSingleToolMessage(msg);
  });
}

export interface EpochCompactorOptions {
  keepRecentToolMessages?: number;
  charBudget?: number;
  maxUncompactedTools?: number;
  maxUncompactedImages?: number;
}

/**
 * Cache-preserving epoch compactor.
 *
 * Instead of modifying a different earlier message on every single step (which invalidates
 * OpenAI's KV prefix cache on every step), this compactor keeps history strictly append-only
 * until uncompacted tool outputs exceed `charBudget`, `maxUncompactedTools`, or
 * `maxUncompactedImages`. When an epoch triggers, older tool messages are compacted once
 * and frozen into `frozenPrefix`, so all following steps remain 100% prefix-cacheable.
 */
export class EpochContextCompactor {
  private readonly keepRecent: number;
  private readonly charBudget: number;
  private readonly maxUncompactedTools: number;
  private readonly maxUncompactedImages: number;
  private frozenPrefix: ModelMessage[] = [];
  private frozenSourceLen = 0;
  private epochCount = 0;

  constructor(opts: EpochCompactorOptions = {}) {
    this.keepRecent = Math.max(1, opts.keepRecentToolMessages ?? 2);
    this.charBudget = opts.charBudget ?? EPOCH_COMPACTION_CHAR_BUDGET;
    this.maxUncompactedTools = opts.maxUncompactedTools ?? EPOCH_COMPACTION_MAX_UNCOMPACTED_TOOLS;
    this.maxUncompactedImages = opts.maxUncompactedImages ?? EPOCH_COMPACTION_MAX_UNCOMPACTED_IMAGES;
  }

  get compactions(): number {
    return this.epochCount;
  }

  prepare(rawMessages: readonly ModelMessage[]): { messages: ModelMessage[]; compactedThisStep: boolean } {
    // If messages shrunk (shouldn't happen normally, defensive), reset epoch watermark.
    if (rawMessages.length < this.frozenSourceLen) {
      this.frozenPrefix = [];
      this.frozenSourceLen = 0;
    }

    const tail = rawMessages.slice(this.frozenSourceLen);
    const tailToolIndices: number[] = [];
    let tailChars = 0;
    let tailImages = 0;

    for (let i = 0; i < tail.length; i++) {
      const m = tail[i]!;
      if (m.role === 'tool') {
        tailToolIndices.push(i);
        const stats = measureToolMessage(m);
        tailChars += stats.chars;
        tailImages += stats.images;
      }
    }

    const canCompact = tailToolIndices.length > this.keepRecent;
    const needsCompaction =
      canCompact &&
      (tailChars > this.charBudget ||
        tailToolIndices.length > this.maxUncompactedTools ||
        tailImages >= this.maxUncompactedImages);

    if (!needsCompaction) {
      return {
        messages: [...this.frozenPrefix, ...tail],
        compactedThisStep: false,
      };
    }

    const cutoffInTail = tailToolIndices[tailToolIndices.length - this.keepRecent]!;
    const newlyCompacted = tail.slice(0, cutoffInTail).map((msg) => compactSingleToolMessage(msg));
    this.frozenPrefix = [...this.frozenPrefix, ...newlyCompacted];
    this.frozenSourceLen += cutoffInTail;
    this.epochCount += 1;

    return {
      messages: [...this.frozenPrefix, ...tail.slice(cutoffInTail)],
      compactedThisStep: true,
    };
  }
}

const EXPLICIT_OPENAI_BP = { promptCacheBreakpoint: { mode: 'explicit' as const } };
const EPHEMERAL_ANTHROPIC_BP = { cacheControl: { type: 'ephemeral' as const } };

type CacheBreakpointOption =
  | { promptCacheBreakpoint: { mode: 'explicit' } }
  | { cacheControl: { type: 'ephemeral' } };

function attachProviderBreakpointToMessage(
  msg: ModelMessage,
  providerKey: 'openai' | 'anthropic',
  bp: CacheBreakpointOption,
): ModelMessage {
  if (msg.role === 'tool' && Array.isArray(msg.content) && msg.content.length > 0) {
    const nextContent = msg.content.map((part, i) => {
      if (i !== msg.content.length - 1 || !part || typeof part !== 'object' || part.type !== 'tool-result') {
        return part;
      }
      const rec = part as unknown as Record<string, unknown>;
      const output = rec.output as Record<string, unknown> | undefined;
      if (output && typeof output === 'object' && output.type === 'content' && Array.isArray(output.value) && output.value.length > 0) {
        const lastIdx = output.value.length - 1;
        const nextVal = output.value.map((item, idx) => {
          if (idx !== lastIdx || !item || typeof item !== 'object') return item;
          const itemRec = item as Record<string, unknown>;
          const prevPo = (itemRec.providerOptions as Record<string, unknown> | undefined) ?? {};
          const prevProvider = (prevPo[providerKey] as Record<string, unknown> | undefined) ?? {};
          return {
            ...itemRec,
            providerOptions: { ...prevPo, [providerKey]: { ...prevProvider, ...bp } },
          };
        });
        return { ...rec, output: { ...output, value: nextVal } };
      }
      const prevPo = (rec.providerOptions as Record<string, unknown> | undefined) ?? {};
      const prevProvider = (prevPo[providerKey] as Record<string, unknown> | undefined) ?? {};
      return {
        ...rec,
        providerOptions: { ...prevPo, [providerKey]: { ...prevProvider, ...bp } },
      };
    });
    return { ...msg, content: nextContent as typeof msg.content };
  }

  if (msg.role === 'user') {
    if (typeof msg.content === 'string') {
      return {
        ...msg,
        content: [
          {
            type: 'text',
            text: msg.content,
            providerOptions: { [providerKey]: { ...bp } },
          },
        ],
      };
    }
    if (Array.isArray(msg.content) && msg.content.length > 0) {
      const lastIdx = msg.content.length - 1;
      const nextContent = msg.content.map((part, i) => {
        if (i !== lastIdx || !part || typeof part !== 'object') return part;
        const rec = part as unknown as Record<string, unknown>;
        const prevPo = (rec.providerOptions as Record<string, unknown> | undefined) ?? {};
        const prevProvider = (prevPo[providerKey] as Record<string, unknown> | undefined) ?? {};
        return {
          ...rec,
          providerOptions: { ...prevPo, [providerKey]: { ...prevProvider, ...bp } },
        };
      });
      return { ...msg, content: nextContent as typeof msg.content };
    }
  }

  return msg;
}

function findHistoryBreakpointTarget(messages: readonly ModelMessage[]): number {
  if (messages.length < 2) return -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'tool') return i;
  }
  for (let i = messages.length - 2; i >= 0; i--) {
    if (messages[i]?.role === 'user') return i;
  }
  return -1;
}

/**
 * Places a rolling explicit OpenAI `prompt_cache_breakpoint` on the latest tool result (or
 * prior user turn on resumed sessions) so subsequent steps read the full growing prefix at
 * 95% off (`$0.05/1M` on `gpt-6.1-terra`) under `prompt_cache_options: { mode: 'explicit' }`.
 *
 * Returns a new array without mutating `messages`.
 */
export function withOpenAiHistoryCacheBreakpoint(messages: readonly ModelMessage[]): ModelMessage[] {
  const targetIdx = findHistoryBreakpointTarget(messages);
  if (targetIdx < 0) return [...messages];
  return messages.map((msg, idx) =>
    idx === targetIdx ? attachProviderBreakpointToMessage(msg, 'openai', EXPLICIT_OPENAI_BP) : msg,
  );
}

/**
 * Places a rolling Anthropic ephemeral `cacheControl` breakpoint on the latest tool result
 * (or prior user turn on resumed sessions) so Claude Haiku 5.5 reads the full prefix at
 * 90% off (`$0.01/1M` for prompts <= 100K tokens).
 */
export function withAnthropicHistoryCacheBreakpoint(messages: readonly ModelMessage[]): ModelMessage[] {
  const targetIdx = findHistoryBreakpointTarget(messages);
  if (targetIdx < 0) return [...messages];
  return messages.map((msg, idx) =>
    idx === targetIdx ? attachProviderBreakpointToMessage(msg, 'anthropic', EPHEMERAL_ANTHROPIC_BP) : msg,
  );
}

function stableCanonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableCanonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableCanonicalJson(v)}`).join(',')}}`;
}

export interface LoopCheckResult {
  stuck: boolean;
  repeatedCall?: string;
  count: number;
}

/**
 * Detects agent doom-loops (repeating the exact same tool call + arguments across steps,
 * even when the tool returns `ok: true` without making progress).
 */
export class DoomLoopDetector {
  private readonly windowSize: number;
  private readonly recentStepKeys: string[] = [];

  constructor(windowSize = 6) {
    this.windowSize = Math.max(3, windowSize);
  }

  recordStep(toolCalls: ReadonlyArray<{ toolName: string; input: unknown }>): LoopCheckResult {
    if (toolCalls.length === 0) {
      this.recentStepKeys.push('');
      if (this.recentStepKeys.length > this.windowSize) this.recentStepKeys.shift();
      return { stuck: false, count: 0 };
    }
    const sig = toolCalls
      .map((tc) => `${tc.toolName}:${stableCanonicalJson(tc.input)}`)
      .sort()
      .join('|');
    this.recentStepKeys.push(sig);
    if (this.recentStepKeys.length > this.windowSize) this.recentStepKeys.shift();

    const matches = this.recentStepKeys.filter((k) => k === sig).length;
    if (matches >= 2) {
      const names = [...new Set(toolCalls.map((tc) => tc.toolName))].join(', ');
      return { stuck: true, repeatedCall: names, count: matches };
    }
    return { stuck: false, count: matches };
  }
}

const PASSIVE_CAPTCHA_FOOTER_RE =
  /protected\s+by\s+(?:re)?captcha|recaptcha\s+(?:privacy|terms)|google\s+privacy\s+policy\s+and\s+terms\s+of\s+service\s+apply/gi;

const ACTIVE_CAPTCHA_CHALLENGE_RE =
  /\b(?:verify\s+you\s+are\s+human|i['’]m\s+not\s+a\s+robot|complete\s+the\s+captcha|solve\s+(?:the\s+)?captcha|type\s+the\s+characters|security\s+check|are\s+you\s+a\s+robot|press\s+and\s+hold|cf-turnstile|challenge-platform|arkose|funcaptcha)\b/i;

const ASSISTANT_CAPTCHA_RE =
  /\b(?:captcha|recaptcha|turnstile|hcaptcha|verify\s+you\s+are\s+human|human\s+verification)\b/i;

/**
 * Detects an active CAPTCHA / bot challenge while ignoring passive `"Protected by reCAPTCHA"`
 * privacy footers that appear on millions of normal websites (which previously caused false-positive
 * cross-provider escalations to uncached `gemini-helium` on every step).
 */
export function detectActiveCaptchaChallenge(assistantText: string, toolOutputs: readonly string[]): boolean {
  if (assistantText && ASSISTANT_CAPTCHA_RE.test(assistantText)) {
    return true;
  }
  for (const raw of toolOutputs) {
    if (!raw) continue;
    const stripped = raw.replace(PASSIVE_CAPTCHA_FOOTER_RE, '');
    if (ACTIVE_CAPTCHA_CHALLENGE_RE.test(stripped)) {
      return true;
    }
  }
  return false;
}

/**
 * Dynamically tunes OpenAI `reasoningEffort` per step:
 * - Final wrap-up step (`toolChoice: 'none'`): `'none'` (fast Markdown synthesis, zero reasoning tokens).
 * - Error/loop recovery on the hot OpenAI KV cache: `'medium'` (smarter recovery at 1/30th the input cost of switching providers).
 * - Standard execution steps: `'low'` (fast + accurate).
 */
export function chooseOpenAiReasoningEffort(input: {
  isFinalStep: boolean;
  consecutiveToolErrors: number;
  doomLoopCount: number;
  isCheapModel?: boolean;
  decisionRequestedHigherEffort?: boolean;
}): 'none' | 'low' | 'medium' {
  if (input.isCheapModel) return 'none';
  if (input.isFinalStep) return 'none';
  if (input.consecutiveToolErrors >= 1 || input.doomLoopCount >= 2 || input.decisionRequestedHigherEffort) {
    return 'medium';
  }
  return 'low';
}

/**
 * Dynamically tunes Anthropic `effort` for `claude-haiku-5-5` (adaptive thinking):
 * - Final wrap-up step: `'low'` (fast Markdown synthesis).
 * - Error, doom-loop, or Decision 2 higher-effort recovery on the hot `$0.01/1M` Anthropic KV cache: `'high'`.
 * - Standard browser/shopping/coding steps: `'low'` (fast burst speed + minimal thinking tokens).
 */
export function chooseAnthropicEffort(input: {
  isFinalStep: boolean;
  consecutiveToolErrors: number;
  doomLoopCount: number;
  decisionRequestedHigherEffort?: boolean;
}): 'low' | 'medium' | 'high' {
  if (input.isFinalStep) return 'low';
  if (input.consecutiveToolErrors >= 1 || input.doomLoopCount >= 2 || input.decisionRequestedHigherEffort) {
    return 'high';
  }
  return 'low';
}

/**
 * True for low-cost models strong enough for full multi-step browser/shopping/visual automation:
 * - `claude-haiku-5-5` ($0.10/$0.50, 72.4% OSWorld 2.1, 64.8% SWE-bench Pro vs `gpt-6.1-terra` at 10x cost)
 * - `gemini-3.5-flash-lite` ($0.30/$2.50, 74.0% OSWorld-Verified, 350+ tok/s)
 */
export function isAgenticCheapModel(modelId?: string | null): boolean {
  if (!modelId) return false;
  const lower = modelId.trim().toLowerCase();
  return lower.includes('claude-haiku-5-5') || lower.includes('haiku-5-5') || lower.includes('3.5-flash-lite');
}

const COMPLEX_TASK_RE =
  /\b(buy|purchase|order|checkout|pay|book|reserve|ticket|flight|hotel|login|sign\s*in|password|2fa|otp|compare|multi|all\s+\d+|spreadsheet|csv|pdf|repo|git|github|pr\b|code|fix|bug|test|build|deploy|script|refactor|screenshot|seat\s*map|compra|pagar|reservar)\b/i;

const SIMPLE_LOOKUP_RE =
  /\b(check|what\s+is|what's|get|find|lookup|look\s+up|fetch|read|status|price\s+of|hours|open|weather|stock\s+price|score|summary|summarize|extract|verify|confirm|cu[aá]nto|horario|precio)\b/i;

/**
 * Decides whether a task should start on `cheapModel`:
 * - For `claude-haiku-5-5` paired with Anthropic's server-side `advisor_20260301` (`advisorEnabled`):
 *   handles browser, shopping, visual, AND standard coding/checkout tasks directly on its `$0.01/1M`
 *   KV cache, reserving `gpt-6.1-terra` only for `hard_vm` tasks.
 * - For `claude-haiku-5-5` without advisor or `gemini-3.5-flash-lite`: handles browser, shopping,
 *   visual, and everyday tasks, reserving `gpt-6.1-terra` for coding, checkout, or `hard_vm`.
 * - For `gpt-6-luna` (48.9% OSWorld 2.1): stays restricted to simple read-only lookups (<= 3 steps)
 *   or tasks explicitly pre-routed to `light_vm` without coding/checkout/visual skills.
 */
export function shouldStartOnCheapModel(input: {
  description: string;
  initialSkills: readonly string[];
  isResume: boolean;
  cheapModelAvailable: boolean;
  cheapModelId?: string | null;
  advisorEnabled?: boolean;
  taskRouteLane?: 'light_vm' | 'standard_vm' | 'hard_vm';
}): boolean {
  if (!input.cheapModelAvailable) return false;
  if (input.taskRouteLane === 'hard_vm') return false;

  const isCoding = input.initialSkills.includes('coding');
  const isCheckout = input.initialSkills.includes('checkout');

  if (isAgenticCheapModel(input.cheapModelId)) {
    const isHaiku = Boolean(input.cheapModelId?.toLowerCase().includes('haiku-5-5'));
    if (isHaiku && input.advisorEnabled) {
      return true;
    }
    if (isCoding || isCheckout) return false;
    return true;
  }

  if (input.isResume) return false;
  const desc = input.description.trim();
  if (!desc) return false;
  if (isCheckout || isCoding || input.initialSkills.includes('visual')) {
    return false;
  }
  if (input.taskRouteLane === 'light_vm') return true;
  if (desc.length > 260) return false;
  if (COMPLEX_TASK_RE.test(desc)) return false;
  return SIMPLE_LOOKUP_RE.test(desc);
}

export interface EscalationCheckInput {
  stepNumber: number;
  consecutiveToolErrors: number;
  lastStepUsedComputerVision: boolean;
  lastStepMentionedCaptcha: boolean;
  doomLoopCount?: number;
  escalationAvailable: boolean;
}

/**
 * Picks whether this step should temporarily escalate from `defaultModel` (e.g. `gpt-6.1-terra`)
 * to `escalationModel` (e.g. `gemini-helium`). Returns true only when genuinely stuck or handling
 * active visual/CAPTCHA snags—letting `gpt-6.1-terra` with `reasoningEffort: 'medium'` resolve
 * 1–2 ordinary tool errors while preserving the 95%-off OpenAI KV cache.
 */
export function shouldEscalateStep(input: EscalationCheckInput): { escalate: boolean; reason?: string } {
  if (!input.escalationAvailable) return { escalate: false };
  if (input.lastStepMentionedCaptcha) {
    return { escalate: true, reason: 'captcha_vision' };
  }
  if ((input.doomLoopCount ?? 0) >= 3) {
    return { escalate: true, reason: 'doom_loop_recovery' };
  }
  if (input.lastStepUsedComputerVision && input.consecutiveToolErrors >= 1) {
    return { escalate: true, reason: 'desktop_vision_recovery' };
  }
  if (input.consecutiveToolErrors >= 3) {
    return { escalate: true, reason: 'repeated_tool_errors' };
  }
  return { escalate: false };
}
