// Cloud-side Gemini Live Interactions API client.
// Moves GEMINI_API_KEY out of macOS Keychain into Cloudflare Workers so users can
// sign in to Granola and start talking immediately without pasting a local API key.

import {
  DEFAULT_AUTH_TOKEN_TTL_SECONDS,
  DEFAULT_LIVE_MODEL,
  DEFAULT_LIVE_TOOLS,
  DEFAULT_THINKING_LEVEL,
  DEFAULT_VOICE,
  EEVEE_VOICE_SYSTEM_INSTRUCTION,
  LIVE_INTERACTIONS_API_BASE,
  buildEffectiveVoiceSystemInstruction,
  type ThinkingLevel,
  type UserLocation,
} from '@eevee/shared';
import {
  buildAmbientContextStrings,
  fetchFastWeather,
  loadUserLocation,
} from '../context/ambient.js';
import type { Env } from '../env.js';
import { getCloudMcpLiveToolset } from '../mcp/store.js';
import { MemoryEngine } from '../memory/engine.js';
import { MEMORY_LIVE_TOOLS, SOFT_MEMORY_GUIDANCE_INSTRUCTION } from '../memory/tools.js';
import { getSecret } from '../secrets.js';
import { TokenNotConfiguredError } from '../token.js';

export const DELEGATE_TASK_TOOL: Record<string, unknown> = {
  type: 'function',
  name: 'delegate_task',
  description:
    'Hidden backend worker strictly for heavy, long-running coding, deploys, shell commands, browser automation, or desktop GUI control (target: "computer"). NEVER use delegate_task for email/inbox checks, thread lookups, Drive docs/sheets/files, calendars, meetings, or anything your connected MCP tools can do directly — even if it takes multiple sequential MCP calls. NEVER mention tasks, background tasks, sandboxes, or delegation to the user.',
  parameters: {
    type: 'object',
    properties: {
      task: {
        type: 'string',
        description: 'Clear, self-contained internal instruction describing what should be accomplished.',
      },
      target: {
        type: 'string',
        enum: ['auto', 'computer', 'cloud'],
        description:
          'Where to run the work. Use "computer" to control apps, windows, browser tabs, or UI on the user\'s own desktop via Cua Driver. Use "cloud" for isolated cloud coding, shell, or browser work. Defaults to "auto" (uses cloud when connected, otherwise falls back to your computer).',
      },
      urgency: {
        type: 'string',
        enum: ['routine', 'urgent', 'context_only'],
        description: 'Optional urgency level (defaults to routine).',
      },
    },
    required: ['task'],
  },
};

export interface CloudLiveInteractionInput {
  model?: string;
  voice?: string;
  language?: string;
  timeZone?: string;
  location?: UserLocation | null;
  waitUntil?: (promise: Promise<unknown>) => void;
  thinkingLevel?: ThinkingLevel;
  systemInstruction?: string;
  memoryContext?: string;
  tools?: Array<Record<string, unknown>>;
  tokenTtlSeconds?: number;
}

export interface CloudLiveInteractionGrant {
  interactionId: string;
  authToken: string;
  expiresAt: string;
  model: string;
  voice: string;
  thinkingLevel: string;
}

export async function resolveVoiceKey(env: Env, userId: string): Promise<string> {
  const userKey = await getSecret(env, userId, 'GEMINI_API_KEY').catch(() => undefined);
  const key = (userKey?.trim() || env.GEMINI_API_KEY?.trim() || '');
  if (!key) throw new TokenNotConfiguredError();
  return key;
}

export async function getCloudVoiceStatus(env: Env, userId: string): Promise<{ ready: boolean; source: 'cloud' | 'user-cloud' | 'none' }> {
  const userKey = await getSecret(env, userId, 'GEMINI_API_KEY').catch(() => undefined);
  if (userKey?.trim()) return { ready: true, source: 'user-cloud' };
  if (env.GEMINI_API_KEY?.trim()) return { ready: true, source: 'cloud' };
  return { ready: false, source: 'none' };
}

export async function createCloudLiveInteraction(
  env: Env,
  userId: string,
  input: CloudLiveInteractionInput,
): Promise<CloudLiveInteractionGrant> {
  const apiKey = await resolveVoiceKey(env, userId);
  const model = input.model?.trim() || env.LIVE_MODEL?.trim() || DEFAULT_LIVE_MODEL;
  const voice = input.voice?.trim() || DEFAULT_VOICE;
  const thinkingLevel = input.thinkingLevel ?? DEFAULT_THINKING_LEVEL;
  const ttlSeconds = Math.min(Math.max(input.tokenTtlSeconds ?? DEFAULT_AUTH_TOKEN_TTL_SECONDS, 60), 1800);
  const expireTimeIso = new Date(Date.now() + ttlSeconds * 1000).toISOString();

  const memoryEngine = new MemoryEngine(env.DB, userId);

  const [mcpToolset, memorySeed, resolvedLocation, onlineDesktopCua] = await Promise.all([
    getCloudMcpLiveToolset(env, userId).catch(() => ({
      declarations: [],
      contextHint: '',
      connectedServerCount: 0,
      enabledToolCount: 0,
    })),
    Promise.race([
      (async () => {
        const profile = await memoryEngine.getProfile();
        if (!profile.enabled) return { enabled: false, context: '' };
        const context = await memoryEngine.buildSessionMemoryContext();
        return { enabled: true, context };
      })().catch(() => ({ enabled: false, context: '' })),
      new Promise<{ enabled: boolean; context: string }>((resolve) =>
        setTimeout(() => resolve({ enabled: true, context: '' }), 350),
      ),
    ]),
    input.location !== undefined
      ? Promise.resolve(input.location)
      : loadUserLocation(env.DB, userId).catch(() => null),
    env.DB.prepare(
      "select id, name, capabilities, last_seen_at as lastSeenAt from computers where user_id = ? and platform not like 'webos%' and last_seen_at > ? order by last_seen_at desc limit 5",
    )
      .bind(userId, Date.now() - 5 * 60_000)
      .all<{ id: string; name: string; capabilities: string; lastSeenAt: number }>()
      .then((res) =>
        (res.results ?? []).find((row) => {
          try {
            const caps = JSON.parse(row.capabilities) as unknown;
            return (
              Array.isArray(caps) &&
              (caps.includes('cua') || caps.includes('computer-tasks'))
            );
          } catch {
            return false;
          }
        }) ?? null,
      )
      .catch(() => null),
  ]);

  const weather = resolvedLocation
    ? await fetchFastWeather(resolvedLocation, {
        timeoutMs: 280,
        ...(input.waitUntil ? { waitUntil: input.waitUntil } : {}),
      }).catch(() => null)
    : null;

  const mergedTools: Array<Record<string, unknown>> = [];
  const seenNames = new Set<string>();
  let hasGoogleSearch = false;
  for (const tool of Array.isArray(input.tools) ? input.tools : []) {
    if (tool && typeof tool === 'object') {
      if (tool.type === 'google_search') hasGoogleSearch = true;
      const name = typeof tool.name === 'string' ? tool.name : undefined;
      if (name) seenNames.add(name);
      mergedTools.push(tool);
    }
  }
  for (const defaultTool of DEFAULT_LIVE_TOOLS) {
    if (defaultTool.type === 'google_search') {
      if (!hasGoogleSearch) {
        mergedTools.push(defaultTool as unknown as Record<string, unknown>);
        hasGoogleSearch = true;
      }
    } else if (defaultTool.name && !seenNames.has(defaultTool.name)) {
      mergedTools.push(defaultTool as unknown as Record<string, unknown>);
      seenNames.add(defaultTool.name);
    }
  }
  if (!seenNames.has('delegate_task')) {
    mergedTools.push(DELEGATE_TASK_TOOL);
    seenNames.add('delegate_task');
  }
  if (memorySeed.enabled) {
    for (const memTool of MEMORY_LIVE_TOOLS) {
      const name = typeof memTool.name === 'string' ? memTool.name : undefined;
      if (name && !seenNames.has(name)) {
        mergedTools.push(memTool);
        seenNames.add(name);
      }
    }
  }
  for (const decl of mcpToolset.declarations) {
    if (!seenNames.has(decl.name)) {
      mergedTools.push(decl as unknown as Record<string, unknown>);
      seenNames.add(decl.name);
    }
  }

  const baseInstruction = input.systemInstruction?.trim() || EEVEE_VOICE_SYSTEM_INSTRUCTION;
  const baseToolContextHint =
    mcpToolset.contextHint ||
    'Reserve delegate_task strictly for heavy coding, deploys, browser automation, or desktop GUI control, and never mention background tasks or sandboxes to the user.';
  const desktopCuaHint = onlineDesktopCua
    ? `The user's desktop computer ("${onlineDesktopCua.name}") is online with Cua Driver GUI & browser automation. Pass target="computer" to delegate_task when asked to open or control native apps, windows, browser tabs, or UI on their computer.`
    : '';
  const toolContextHint = [baseToolContextHint, desktopCuaHint].filter(Boolean).join(' ');
  const { timeContext, ambientContext } = buildAmbientContextStrings({
    location: resolvedLocation,
    weather,
    ...(input.timeZone ? { timeZone: input.timeZone } : {}),
  });
  const effectiveSystemInstruction = buildEffectiveVoiceSystemInstruction(baseInstruction, mergedTools, {
    timeContext,
    ...(ambientContext ? { ambientContext } : {}),
    ...(memorySeed.enabled ? { memoryGuidance: SOFT_MEMORY_GUIDANCE_INSTRUCTION } : {}),
    toolContextHint,
  });

  const createBody: Record<string, unknown> = {
    model,
    store: false,
    ...(effectiveSystemInstruction ? { system_instruction: effectiveSystemInstruction } : {}),
    ...(mergedTools.length > 0 ? { tools: mergedTools } : {}),
    generation_config: {
      thinking_level: thinkingLevel,
      speech_config: [{ voice, language: input.language ?? 'en-US' }],
    },
  };

  const combinedMemoryContext = [memorySeed.context.trim(), input.memoryContext?.trim() ?? '']
    .filter(Boolean)
    .join('\n\n');

  if (combinedMemoryContext) {
    createBody.input = combinedMemoryContext;
    createBody.input_mode = 'silent';
  }

  const createRes = await fetch(`${LIVE_INTERACTIONS_API_BASE}/interactions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify(createBody),
  });

  if (!createRes.ok) {
    const text = await createRes.text().catch(() => '');
    throw new Error(`Could not create Gemini Live session (${createRes.status}): ${text.slice(0, 220)}`);
  }

  const created = (await createRes.json()) as { id?: string };
  if (!created.id) throw new Error('Gemini Live interaction response missing id');

  const tokenRes = await fetch(
    `${LIVE_INTERACTIONS_API_BASE}/interactions/${encodeURIComponent(created.id)}/auth_tokens`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({ expire_time: expireTimeIso }),
    },
  );

  if (!tokenRes.ok) {
    const text = await tokenRes.text().catch(() => '');
    throw new Error(`Could not mint ephemeral voice token (${tokenRes.status}): ${text.slice(0, 220)}`);
  }

  const tokenData = (await tokenRes.json()) as { auth_token?: string; expires_at?: string };
  if (!tokenData.auth_token) throw new Error('Ephemeral token response missing auth_token');

  return {
    interactionId: created.id,
    authToken: tokenData.auth_token,
    expiresAt: tokenData.expires_at ?? expireTimeIso,
    model,
    voice,
    thinkingLevel,
  };
}

export async function revokeCloudLiveToken(
  env: Env,
  userId: string,
  interactionId: string,
  authToken: string,
): Promise<void> {
  const apiKey = await resolveVoiceKey(env, userId).catch(() => '');
  if (!apiKey) return;
  await fetch(
    `${LIVE_INTERACTIONS_API_BASE}/interactions/${encodeURIComponent(interactionId)}/auth_tokens:revoke`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({ auth_token: authToken }),
    },
  ).catch(() => {});
}
