import type { MemoryKind } from '@granola/shared';
import type { ToolOutcome, ToolRegistration } from '../router.js';

const KINDS: MemoryKind[] = ['preference', 'active_task', 'conversation_summary', 'fact'];

/**
 * save_memory and search_memory.
 *
 * Both are NON_BLOCKING: writing a preference is reversible and does not need
 * a human yes. They run mid-conversation without interrupting the voice loop.
 */
export function createMemoryTools(): ToolRegistration[] {
  return [saveMemoryTool(), searchMemoryTool()];
}

function saveMemoryTool(): ToolRegistration {
  return {
    definition: {
      name: 'save_memory',
      description:
        'Persist a durable fact about the user: a preference, an active task, a conversation summary, or a fact.',
      effect: 'NON_BLOCKING',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'The fact, in one or two sentences.' },
          kind: { type: 'string', enum: KINDS },
          metadata: { type: 'object', description: 'Optional structured fields.' },
        },
        required: ['text', 'kind'],
        additionalProperties: false,
      },
    },
    execute: async (invocation, ctx): Promise<ToolOutcome> => {
      const raw = (invocation.input ?? {}) as Record<string, unknown>;
      const text = raw.text;
      const kind = raw.kind;
      if (typeof text !== 'string' || text.trim() === '') {
        return { error: { code: 'invalid_input', message: 'text is required' } };
      }
      if (typeof kind !== 'string' || !(KINDS as string[]).includes(kind)) {
        return { error: { code: 'invalid_input', message: `kind must be one of ${KINDS.join(', ')}` } };
      }
      const metadata =
        typeof raw.metadata === 'object' && raw.metadata !== null
          ? (raw.metadata as Record<string, unknown>)
          : {};
      const record = await ctx.memory.save({ kind: kind as MemoryKind, text, metadata });
      return { output: { id: record.id, kind: record.kind } };
    },
  };
}

function searchMemoryTool(): ToolRegistration {
  return {
    definition: {
      name: 'search_memory',
      description: 'Look up stored preferences, active tasks and past conversation summaries.',
      effect: 'NON_BLOCKING',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          kind: { type: 'string', enum: KINDS },
          limit: { type: 'integer', minimum: 1, maximum: 25 },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
    execute: async (invocation, ctx): Promise<ToolOutcome> => {
      const raw = (invocation.input ?? {}) as Record<string, unknown>;
      const query = raw.query;
      if (typeof query !== 'string' || query.trim() === '') {
        return { error: { code: 'invalid_input', message: 'query is required' } };
      }
      const hits = await ctx.memory.search({
        text: query,
        ...(typeof raw.kind === 'string' ? { kind: raw.kind as MemoryKind } : {}),
        ...(typeof raw.limit === 'number' ? { limit: raw.limit } : {}),
      });
      return {
        output: hits.map((hit) => ({
          text: hit.record.text,
          kind: hit.record.kind,
          score: Number(hit.score.toFixed(3)),
        })),
      };
    },
  };
}
