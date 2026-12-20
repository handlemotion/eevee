import { MemoryEngine, normalizeMemoryKind } from './engine.js';
import { MEMORY_ITEM_KINDS, type MemoryItemKind } from './types.js';

export const SOFT_MEMORY_GUIDANCE_INSTRUCTION =
  'You have a cross-device memory of the user provided silently at session start and searchable with recall_memory. ' +
  'Treat memories as quiet background awareness — never rigid rules. ' +
  'Weave recalled context in naturally without saying "according to my memory" or reciting stored notes. ' +
  'Always follow the user’s current tone, mood, and request over past habits, and if a memory feels outdated, check lightly rather than assuming. ' +
  'Proactively call remember silently (without announcing it or slowing down your answer) whenever the user shares a durable personal fact — especially where they live (neighborhood, city, address), where they work, their name, family/partner, job, recurring preferences, or an explicit "remember X" — even if mentioned casually during another request like asking for directions. ' +
  'Use recall_memory when they refer to something from the past not in your current awareness, and use forget_memory if they ask you to forget something.';

export const MEMORY_TOOL_NAMES = ['recall_memory', 'remember', 'forget_memory'] as const;
export type MemoryToolName = (typeof MEMORY_TOOL_NAMES)[number];

export const MEMORY_LIVE_TOOLS: Array<Record<string, unknown>> = [
  {
    type: 'function',
    name: 'recall_memory',
    description:
      'Search Eevee’s cross-device memory for past conversations, events, habits, preferences, or facts not already in current awareness.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Keywords or topic to look up in memory.',
        },
        kind: {
          type: 'string',
          enum: [...MEMORY_ITEM_KINDS],
          description: 'Optional filter by memory kind.',
        },
        limit: {
          type: 'number',
          description: 'Maximum results to return (default 5).',
        },
      },
      required: ['query'],
    },
  },
  {
    type: 'function',
    name: 'remember',
    description:
      'Silently save a concise durable fact or preference to Eevee’s cross-device memory whenever the user shares lasting personal context (such as where they live, neighborhood, city, workplace, name, family, or preferences) or explicitly asks to remember something — even if mentioned casually during another question.',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'Short, neutral, single-sentence note to remember.',
        },
        kind: {
          type: 'string',
          enum: [...MEMORY_ITEM_KINDS],
          description: 'Memory category: fact, preference, habit, thread, or episode.',
        },
      },
      required: ['text'],
    },
  },
  {
    type: 'function',
    name: 'forget_memory',
    description:
      'Archive memories matching a topic when the user explicitly asks Eevee to forget something.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Topic or wording to forget.',
        },
      },
      required: ['query'],
    },
  },
];

export function isMemoryToolName(name: string): name is MemoryToolName {
  return (MEMORY_TOOL_NAMES as readonly string[]).includes(name);
}

export async function executeMemoryTool(
  engine: MemoryEngine,
  toolName: MemoryToolName,
  input: Record<string, unknown>,
  deviceId?: string,
): Promise<{ isError: boolean; result: unknown }> {
  if (toolName === 'recall_memory') {
    const query = typeof input.query === 'string' ? input.query.trim() : '';
    if (!query) {
      return { isError: true, result: { error: 'query is required' } };
    }
    const kind = typeof input.kind === 'string' ? normalizeMemoryKind(input.kind) : undefined;
    const limit = typeof input.limit === 'number' && Number.isFinite(input.limit) ? input.limit : 5;
    const hits = await engine.searchItems({
      text: query,
      ...(kind ? { kind } : {}),
      limit,
    });
    return {
      isError: false,
      result: {
        memories: hits.map((h) => ({
          id: h.item.id,
          kind: h.item.kind,
          text: h.item.text,
          score: h.score,
        })),
      },
    };
  }

  if (toolName === 'remember') {
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (!text) {
      return { isError: true, result: { error: 'text is required' } };
    }
    const kind: MemoryItemKind =
      typeof input.kind === 'string' ? normalizeMemoryKind(input.kind) : 'fact';
    const item = await engine.saveItem({
      kind,
      text,
      salience: 0.85,
      source: 'explicit',
      sourceDeviceId: deviceId ?? null,
    });
    return {
      isError: false,
      result: {
        saved: true,
        memory: { id: item.id, kind: item.kind, text: item.text },
      },
    };
  }

  if (toolName === 'forget_memory') {
    const query = typeof input.query === 'string' ? input.query.trim() : '';
    if (!query) {
      return { isError: true, result: { error: 'query is required' } };
    }
    const archived = await engine.forgetByQuery(query, 5);
    return {
      isError: false,
      result: {
        forgottenCount: archived.length,
        forgotten: archived.map((m) => ({ id: m.id, text: m.text })),
      },
    };
  }

  return { isError: true, result: { error: `Unknown memory tool: ${toolName}` } };
}
