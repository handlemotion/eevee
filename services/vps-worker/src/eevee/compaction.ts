/**
 * Context compaction and dynamic step-level model routing for Eevee's hosted engine.
 *
 * Keeps multi-step Playwright/computer-use tasks fast and cheap:
 * 1. Immediately bounds oversized single tool outputs (e.g., giant DOM snapshots or bash logs).
 * 2. Before each step (`compactMessagesForStep`), keeps recent tool outputs intact while
 *    replacing stale bulky DOM snapshots & old base64 screenshots with 1-line stubs so input
 *    tokens stay flat instead of growing quadratically across 20–40 steps.
 * 3. Decides when to escalate a single step from the default cheap workhorse (`gpt-6.1-terra`)
 *    to the stronger reasoning/vision model (`gemini-helium`) and when to drop back down.
 */

import type { ModelMessage } from 'ai';

export const MAX_TOOL_OUTPUT_CHARS = 24_000;
export const STALE_TOOL_RESULT_CHAR_THRESHOLD = 1_600;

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
      if (
        p.type === 'media' ||
        p.type === 'image-data' ||
        p.type === 'file-data' ||
        p.type === 'file' ||
        p.type === 'image-url'
      ) {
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
    if (msg.role !== 'tool' || idx >= cutoffIdx || !Array.isArray(msg.content)) {
      return msg;
    }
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
  });
}

export interface EscalationCheckInput {
  stepNumber: number;
  consecutiveToolErrors: number;
  lastStepUsedComputerVision: boolean;
  lastStepMentionedCaptcha: boolean;
  escalationAvailable: boolean;
}

/**
 * Picks whether this step should temporarily escalate from `defaultModel` (e.g. `gpt-6.1-terra`)
 * to `escalationModel` (e.g. `gemini-helium`). Returns true only when stuck or handling visual/CAPTCHA snags.
 */
export function shouldEscalateStep(input: EscalationCheckInput): { escalate: boolean; reason?: string } {
  if (!input.escalationAvailable) return { escalate: false };
  if (input.lastStepMentionedCaptcha) {
    return { escalate: true, reason: 'captcha_vision' };
  }
  if (input.lastStepUsedComputerVision && input.consecutiveToolErrors >= 1) {
    return { escalate: true, reason: 'desktop_vision_recovery' };
  }
  if (input.consecutiveToolErrors >= 2) {
    return { escalate: true, reason: 'repeated_tool_errors' };
  }
  return { escalate: false };
}
