import { MemoryEngine, normalizeMemoryKind } from './engine.js';
import { lookupPeople, upsertPerson } from './people.js';
import { MEMORY_ITEM_KINDS, type MemoryItemKind } from './types.js';

export const CLARIFICATION_GUIDANCE_INSTRUCTION =
  'Resolve first, ask once, save forever: ' +
  'Before asking the user for a name, email, phone number, or past detail, silently check lookup_person, recall_memory, and connected tools (such as email, Drive, meetings, or contacts). ' +
  'An account, customer or reference number for a bill or service is different: check only this conversation, photos the user sent, and recall_memory, then ask for it. ' +
  'Never ask permission to perform read-only lookups ("want me to check your inbox / Drive / notes?") — just check the connected sources that would really have the answer in parallel and report what you found, even when the exact source they asked about is unavailable. ' +
  'For reversible or low-stakes requests, act on sensible defaults without asking unnecessary follow-ups or multi-question checklists. ' +
  'Ask ONE short, natural question only when a single missing detail genuinely blocks a side-effecting action or is risky to guess (for example, texting mom when she is not in known people or contacts). ' +
  'As soon as the user supplies the missing person or fact, silently call save_person or remember right away so you never have to ask again.';

export const SOFT_MEMORY_GUIDANCE_INSTRUCTION =
  'You have a cross-device memory of the user provided silently at session start and searchable with recall_memory and lookup_person. ' +
  'Treat memories as quiet background awareness — never rigid rules. ' +
  'Weave recalled context in naturally without saying "according to my memory" or reciting stored notes. ' +
  'Always follow the user’s current tone, mood, and request over past habits, and if a memory feels outdated, check lightly rather than assuming. ' +
  'Proactively call remember (for durable facts, preferences, or open loops) or save_person (when you learn someone’s name, relationship, email, phone, or handle) silently without announcing it or slowing down your answer. ' +
  'Use lookup_person before asking for someone’s contact info, recall_memory when they refer to something from the past not in current awareness, and forget_memory if they ask you to forget something.';

export const MEMORY_TOOL_NAMES = [
  'recall_memory',
  'remember',
  'forget_memory',
  'save_person',
  'lookup_person',
] as const;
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
  {
    type: 'function',
    name: 'save_person',
    description:
      'Silently save or update a person in Eevee’s contact memory (name, relationship like mom/co-founder/dentist, aliases, email, phone, handle, or short note) so future requests resolve them in one shot.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Person’s name (e.g. "María Jiménez" or "Dr. Morales").' },
        relationship: { type: 'string', description: 'Relationship or role (e.g. "mom", "co-founder", "dentist").' },
        aliases: {
          type: 'array',
          items: { type: 'string' },
          description: 'Nicknames or alternate names (e.g. ["Mom", "Mamá"]).',
        },
        email: { type: 'string', description: 'Email address if known.' },
        phone: { type: 'string', description: 'Phone number if known.' },
        handle: { type: 'string', description: 'Chat/social handle if known.' },
        notes: { type: 'string', description: 'Short helpful context (e.g. "Clinic in Polanco").' },
      },
      required: ['name'],
    },
  },
  {
    type: 'function',
    name: 'lookup_person',
    description:
      'Resolve a person by name, nickname, or relationship (e.g. "mom", "Alex", "dentist") to get their saved email, phone, handle, and notes before asking the user.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Name, nickname, or relationship to look up.' },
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

  if (toolName === 'save_person') {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!name) {
      return { isError: true, result: { error: 'name is required' } };
    }
    const person = await upsertPerson(engine.database, engine.ownerUserId, {
      name,
      ...(typeof input.relationship === 'string' ? { relationship: input.relationship } : {}),
      ...(Array.isArray(input.aliases)
        ? { aliases: input.aliases.filter((a): a is string => typeof a === 'string') }
        : {}),
      ...(typeof input.email === 'string' ? { email: input.email } : {}),
      ...(typeof input.phone === 'string' ? { phone: input.phone } : {}),
      ...(typeof input.handle === 'string' ? { handle: input.handle } : {}),
      ...(typeof input.notes === 'string' ? { notes: input.notes } : {}),
    });
    return {
      isError: false,
      result: {
        saved: true,
        person: {
          id: person.id,
          name: person.name,
          relationship: person.relationship,
          email: person.email,
          phone: person.phone,
          handle: person.handle,
        },
      },
    };
  }

  if (toolName === 'lookup_person') {
    const query = typeof input.query === 'string' ? input.query.trim() : '';
    if (!query) {
      return { isError: true, result: { error: 'query is required' } };
    }
    const hits = await lookupPeople(engine.database, engine.ownerUserId, query, 5);
    return {
      isError: false,
      result: {
        people: hits.map(({ person, score }) => ({
          id: person.id,
          name: person.name,
          relationship: person.relationship,
          aliases: person.aliases,
          email: person.email,
          phone: person.phone,
          handle: person.handle,
          notes: person.notes,
          score,
        })),
      },
    };
  }

  return { isError: true, result: { error: `Unknown memory tool: ${toolName}` } };
}
