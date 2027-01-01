import { ensureD1Columns } from './db-schema.js';
import {
  ATTACHMENT_ONLY_TEXT,
  LIVE_INTERACTIONS_API_BASE,
  SEND_CHAT_MESSAGE_TOOL_NAME,
  SPEAKER_EMBEDDING_MODEL_ID,
  classifyToolSensitivity,
  deriveTaskTitle,
  isTaskScreenLive,
  formatCurrentTimeContext,
  isPlacesReflexToolName,
  inferDeviceKind,
  isPrivateLanIpv4,
  isTimerReflexToolName,
  normalizeArtifactKind,
  normalizeDesktopContext,
  normalizeKnownSpeakers,
  normalizeMacAddress,
  parseChatLinks,
  parseStoredSteps,
  parseReplyTo,
  parseStoredStringList,
  parseStoredUsage,
  parseTaskStream,
  scrubSecrets,
  secretMasks,
  summarizeVoiceProfile,
  validateVoiceEmbeddings,
  type ConfirmationDecision,
  type InputRequestView,
  type NewConfirmationRequest,
  type ReplyTo,
  type SyncedTvConfig,
  type TaskArtifactSummary,
  type TaskUpdateItem,
  type VoiceProfile,
} from '@eevee/shared';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import {
  artifactChatFile,
  getTaskArtifact,
  getTaskArtifactRaw,
  listArtifactCountsByTask,
  listSentArtifactIds,
  listTaskArtifacts,
  saveTaskArtifact,
  saveFinalScreen,
  upsertTaskArtifacts,
} from './tasks/artifacts.js';
import { reportTaskCompletionToChat } from './tasks/completion-reply.js';
import { finalizeAndLogTaskEconomics } from './tasks/economics.js';
import {
  broadcastInputRequestUpdated,
  broadcastTaskUpdated,
  postEeveeChatMessage,
} from './tasks/notify.js';
import {
  handleTaskAnthropicProxy,
  handleTaskDecisionProxy,
  handleTaskGoogleProxy,
  handleTaskOpenAiProxy,
  handleTaskStateGet,
  handleTaskStatePut,
} from './tasks/llm-proxy.js';
import { authenticateTaskRuntimeRequest, mintScreenTicket, verifyScreenTicket } from './tasks/runtime-auth.js';
import { searchUserTasks } from './tasks/search.js';
import {
  appendTaskUpdate,
  getTaskRuntimeState,
  listTaskRuntimeStatesByTaskIds,
  listTaskUpdates,
  resolveEffectiveTaskStatus,
  trySetTaskPausedStatus,
  upsertTaskRuntimeState,
  type TaskRuntimeState,
} from './tasks/runtime-state.js';
import {
  answerInputRequest,
  confirmTaskPayment,
  createInputRequest,
  createPaymentApprovalRequest,
  deleteTaskInputValues,
  failTaskPayment,
  getTaskPaymentGrantState,
  InputError,
  listAvailableInputNames,
  listInputRequests,
  getInputRequest,
  getUnsettledPayment,
  markPaymentAwaitingBank,
  markPaymentUnconfirmed,
  openSecureInputsForTask,
  recordPaymentAuditEvent,
  type PaymentAuditEventType,
} from './inputs/store.js';
import {
  CLOUD_WORKER_CAPABILITY,
  CLOUD_WORKER_ONLINE_WINDOW_MS,
  buildCloudWorkerTaskPayload,
  buildDesktopTaskPrompt,
  createWorkerSessionToken,
  isCloudWorkerDevice,
  isFlyAutoWakeConfigured,
  parseCapabilitiesList,
  resolveCloudWorkerForUser,
  sortDevicesCloudFirst,
} from './tasks/cloud-worker.js';
import {
  handleComputerTaskProgress,
  type ComputerTaskProgressBody,
} from './tasks/computer-progress.js';
import {
  ChatGptAuthError,
  completeChatGptSignIn,
  disconnectChatGpt,
  getChatGptStatus,
  parseChatGptCallbackInput,
  startChatGptSignIn,
  userChatGptAccessToken,
} from './openai/chatgpt-auth.js';
import { checkSession, getAuth, signInMethods, validateProfileImage, type AuthedUser } from './auth/auth.js';
import { createDeviceCode, DeviceFlowError, exchangeDeviceCode } from './auth/device.js';
import {
  extractLocationFromRequest,
  fetchFastWeather,
  parseStoredLocation,
  saveUserLocation,
} from './context/ambient.js';
import { registerPushDevice, removePushDevice } from './push/apns.js';
import { resolveWebRtcIceServers } from './tasks/webrtc-ice.js';
import { executePlacesTool } from './reflex/places.js';
import { executeServerTimerTool } from './reflex/timers.js';
import { runUnifiedChatTurn } from './chat/agent.js';
import { executeDurableChatTurn } from './chat/durable-turn.js';
import { DEFAULT_EDGE_CHAT_MODEL, LIGHT_UTILITY_MODEL, STANDARD_CHAT_MODEL } from './chat/constants.js';
import { runEdgeWebSearch, supportsThinkingLevel, type GeminiContent } from './chat/edge-chat.js';
import { callOpenAiRound, withoutOpenAiParts } from './openai/edge-adapter.js';
import {
  MAX_CHAT_IMAGE_BYTES,
  decodeBase64ToBytes,
  deleteChatImages,
  getChatImage,
  getChatImageRaw,
  isValidChatImageMimeType,
  resolveUploadedChatImages,
  saveChatImageBytes,
  saveChatImages,
  withStoredChatImages,
  type StoredChatImage,
} from './chat/attachments.js';
import { type Env } from './env.js';
import { faviconResponse } from './favicon.js';
import {
  createCloudLiveInteraction,
  getCloudVoiceStatus,
  resolveOpenAiApiKey,
  resolveVoiceKey,
  revokeCloudLiveToken,
  type CloudLiveInteractionInput,
} from './live/interactions.js';
import { executeSendChatFromVoice } from './live/send-chat.js';
import {
  McpConnectionError,
  buildTaskMcpConfig,
  callCloudMcpTool,
  completeMcpOAuth,
  deleteMcpConnection,
  listMcpConnections,
  patchMcpConnection,
  refreshMcpConnection,
  signOutMcpOAuth,
  startMcpOAuth,
  upsertMcpConnection,
  verifyMcpConnections,
} from './mcp/store.js';
import type { CloudMcpUpsertInput } from './mcp/types.js';
import {
  completeOnePasswordCallback,
  connectOnePasswordServiceAccount,
  createOnePasswordAuthorizeUrl,
  disconnectOnePassword,
  getOnePasswordStatus,
  OnePasswordAuthError,
  onePasswordOAuthConfigured,
} from './onepassword/auth.js';
import { isMemoryItemKind, MemoryEngine, normalizeMemoryKind } from './memory/engine.js';
import { recordVoiceSessionTurns } from './memory/continuity.js';
import { executeMemoryTool, isMemoryToolName } from './memory/tools.js';
import type { SessionTranscriptTurn } from './memory/types.js';
import {
  DEFAULT_OPENAI_VOICE,
  EEVEE_PLAN,
  HOSTED_CHAT_MODEL,
  HOSTED_VOICE_MODEL,
  LIVE_MODEL_IDS,
  OPENAI_VOICES,
  computeChatTurnCredits,
  computeDictationCredits,
  computeFlyTaskCredits,
  isOpenAiLiveModel,
  type LiveModelId,
} from '@eevee/shared';
import {
  assertHostedEntitlement,
  clearLegacyUserSecrets,
  flushPendingUsageToStripe,
  getBillingSummary,
  getUserUsageTelemetry,
  maybeScheduleBulkFlush,
  processStripeWebhook,
  recordUsageEvent,
  recordVoiceSessionStart,
  settleVoiceSessionUsage,
  startBillingPortal,
  startSubscriptionCheckout,
} from './billing/store.js';
import { extractGeminiUsage, logLlmUsage, type GeminiUsageMetadata } from './telemetry/llm-usage.js';
import { BillingError, isStripeConfigured } from './billing/stripe.js';
import {
  ensureUserFlyMachine,
  isPlatformFlyConfigured,
  suspendIdleUserFlyMachine,
  suspendUserFlyMachine,
} from './tasks/fly-machines.js';
import { ALLOWED_USER_SECRETS, deleteSecret, getSecret, hostedSecretRejectedMessage, listSecretNames, SecretsUnavailable, setSecret, wrongProviderKeyMessage } from './secrets.js';
import {
  createVaultItem,
  deleteVaultItem,
  listVault,
  openNonCardVaultSecretsForTask,
  updateVaultItem,
  VaultError,
} from './vault/store.js';
import {
  normalizeAccountSettings,
  normalizeDeviceSettings,
  parseSettingsJson,
  type AccountSettings,
  type DeviceSettings,
} from './settings.js';
import { mintEphemeralToken, TokenNotConfiguredError } from './token.js';
import { DictationError, mintDictationGrant } from './dictation.js';
import { IS_LOCAL_DEV } from './dev/local-dev.js';
import { devRoutes } from './dev/routes.js';
import { opsRoutes } from './ops/secrets.js';
import { runWorldPulseCycle, type DeliverWorldPushPayload } from './world/engine.js';
import { syncUserWorldStakes, upsertServiceStakeOnWrite } from './world/stakes.js';
import { listRecentUserWorldDeliveries, listUserWorldStakes } from './world/store.js';
import {
  ensureUserEmailHandle,
  listRecentInboundEmails,
  setUserEmailHandle,
} from './email/handles.js';
import { handleInboundEmail, type DeliverInboundEmailPushPayload } from './email/inbound.js';

export { ConfirmationStoreObject } from './do/confirmation-object.js';
export { TaskCoordinator } from './do/task-coordinator.js';
export { TextSession } from './do/text-session.js';

type Variables = {
  user: AuthedUser;
};

const app = new Hono<{ Bindings: Env; Variables: Variables }>();

// CORS for browser and desktop clients.
app.use('*', async (c, next) => {
  if (c.req.header('upgrade')?.toLowerCase() === 'websocket') {
    return next();
  }
  const allowed = (c.env.ALLOWED_ORIGIN ?? 'https://eevee.work')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  return cors({
    origin: (origin) => (allowed.includes(origin) ? origin : allowed[0] ?? '*'),
    allowHeaders: ['content-type', 'authorization', 'x-idempotency-key', 'x-billing-cron-secret'],
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    credentials: true,
  })(c, next);
});

app.onError((err, c) => {
  if (err instanceof TokenNotConfiguredError) {
    return c.json({ error: err.code, message: err.message }, 503);
  }
  if (err instanceof ChatGptAuthError) {
    return c.json({ error: err.code, message: err.message }, err.status);
  }
  if (err instanceof OnePasswordAuthError) {
    return c.json({ error: err.code, message: err.message }, err.status);
  }
  if (err instanceof VaultError) {
    return c.json({ error: err.code, message: err.message }, err.status);
  }
  if (err instanceof InputError) {
    return c.json({ error: err.code, message: err.message }, err.status);
  }
  if (err instanceof SecretsUnavailable) {
    return c.json({ error: 'secrets_unavailable', message: 'The vault is not configured on this server.' }, 503);
  }
  if (err instanceof DeviceFlowError) {
    return c.json({ error: err.code, message: err.message }, err.status);
  }
  if (err instanceof BillingError) {
    return c.json({ error: err.code, message: err.message, ...(err.details ?? {}) }, err.status);
  }
  if (err instanceof McpConnectionError) {
    return c.json({ error: err.code, message: err.message }, err.status);
  }
  console.error('unhandled error', err);
  return c.json({ error: 'internal_error', message: err.message || 'Internal error' }, 500);
});

// ---------------------------------------------------------------- Health & Pages

function hostedVoiceModel(env: Env): LiveModelId {
  const configured = env.LIVE_MODEL?.trim();
  if (configured && (LIVE_MODEL_IDS as readonly string[]).includes(configured)) {
    return configured as LiveModelId;
  }
  return HOSTED_VOICE_MODEL;
}

function hostedChatModel(env: Env): string {
  return env.CHAT_MODEL?.trim() || HOSTED_CHAT_MODEL;
}

function enforceHostedSettings(env: Env, settings: AccountSettings): AccountSettings {
  const voiceModel = hostedVoiceModel(env);
  const voice =
    isOpenAiLiveModel(voiceModel) && !(OPENAI_VOICES as readonly string[]).includes(settings.voice.toLowerCase())
      ? DEFAULT_OPENAI_VOICE
      : settings.voice;
  return {
    ...settings,
    model: voiceModel,
    voice,
    chatEngine: 'gemini',
  };
}

app.get('/health', (c) => {
  return c.json({
    status: 'ok',
    service: 'eevee',
    features: [
      'auth-otp',
      'tasks-do',
      'onepassword',
      'vault',
      'mcp-connections',
      'computers',
      'antigravity-agy',
      'memory',
      'confirmations',
      'live-voice',
      'saas-billing',
      'stripe-metering',
      'fly-saas-machines',
    ],
    model: hostedVoiceModel(c.env),
    chatModel: hostedChatModel(c.env),
    authConfigured: Boolean(c.env.BETTER_AUTH_SECRET?.trim()),
    secretsConfigured: Boolean(c.env.SECRETS_KEK?.trim()),
    geminiKeyConfigured: Boolean(c.env.GEMINI_API_KEY?.trim()),
    exaKeyConfigured: Boolean(c.env.EXA_API_KEY?.trim()),
    openaiKeyConfigured: Boolean(c.env.OPENAI_API_KEY?.trim()),
    stripeConfigured: isStripeConfigured(c.env),
    flyConfigured: isPlatformFlyConfigured(c.env),
    onePasswordOAuthConfigured: onePasswordOAuthConfigured(c.env),
    emailFrom: c.env.EMAIL_FROM ?? 'sign-in@eevee.work',
  });
});

app.route('/', opsRoutes);

app.get('/signin', (c) => c.redirect(`/login${c.req.query('next') ? `?next=${encodeURIComponent(c.req.query('next')!)}` : ''}`));

// ---------------------------------------------------------------- Better Auth & Desktop Device Flow

// Local dev server only (stripped from production builds): one-click sign-in with seeded data.
if (IS_LOCAL_DEV) app.route('/api/dev', devRoutes);

app.all('/api/auth/*', (c) => getAuth(c.env).handler(c.req.raw));

// Public: it only repeats public site logos, and image tags on the iPhone carry no session.
app.get('/v1/favicon/:host', (c) => faviconResponse(c.req.param('host')));

app.get('/v1/sign-in-methods', (c) => c.json(signInMethods(c.env)));

app.get('/v1/auth/session', async (c) => {
  const session = await checkSession(c.req.raw, c.env);
  if (!session.ok) return c.json({ error: 'unauthorized', message: 'Sign in required' }, 401);
  return c.json({ user: session.user });
});

async function fetchActiveChatTurn(
  env: Env,
  userId: string,
): Promise<{ messageId: string; replyId: string; status: 'queued' | 'running'; startedAt: number } | null> {
  if (!env.TEXT_SESSIONS) return null;
  try {
    const stub = env.TEXT_SESSIONS.get(env.TEXT_SESSIONS.idFromName(`user:${userId}`));
    const res = await stub.fetch('https://text-session/chat/active-turn');
    if (!res.ok) return null;
    const data = (await res.json()) as {
      activeTurn?: { messageId: string; replyId: string; status: 'queued' | 'running'; startedAt: number } | null;
    };
    return data.activeTurn ?? null;
  } catch {
    return null;
  }
}

app.get('/v1/bootstrap', async (c) => {
  const session = await checkSession(c.req.raw, c.env);
  if (!session.ok) return c.json({ error: 'unauthorized', message: 'Sign in required' }, 401);
  warmAmbientFromRequest(c, session.user.id);
  const rawLimit = Number(c.req.query('limit') ?? 40);
  const msgLimit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 200) : 40;
  const rawTaskLimit = Number(c.req.query('taskLimit') ?? 30);
  const taskLimit = Number.isFinite(rawTaskLimit) ? Math.min(Math.max(Math.trunc(rawTaskLimit), 1), 100) : 30;

  const [chatPage, tasks, inputs, mcpConnections, billing, activeTurn] = await Promise.all([
    fetchChatMessagesPage(c.env.DB, session.user.id, { limit: msgLimit }).catch(() => ({
      messages: [],
      hasMore: false,
    })),
    fetchTaskList(c.env, session.user.id, { limit: taskLimit, summary: true }).catch(() => []),
    listInputRequests(c.env, session.user.id, { limit: 30 }).catch(() => [] as InputRequestView[]),
    listMcpConnections(c.env, session.user.id).catch(() => []),
    getBillingSummary(c.env.DB, session.user.id).catch(() => null),
    fetchActiveChatTurn(c.env, session.user.id),
  ]);

  return c.json({
    user: session.user,
    messages: chatPage.messages,
    hasMoreMessages: chatPage.hasMore,
    activeTurn,
    tasks,
    inputs,
    mcpConnections,
    billing,
    hostedProviders: {
      gemini: Boolean(c.env.GEMINI_API_KEY?.trim()),
      openai: Boolean(c.env.OPENAI_API_KEY?.trim()),
    },
  });
});

app.patch('/v1/auth/profile', async (c) => {
  const session = await checkSession(c.req.raw, c.env);
  if (!session.ok) return c.json({ error: 'unauthorized', message: 'Sign in required' }, 401);
  const body = (await c.req.json().catch(() => ({}))) as {
    name?: unknown;
    email?: unknown;
    image?: unknown;
  };
  const hasName = 'name' in body;
  const hasEmail = 'email' in body;
  const hasImage = 'image' in body;
  if (!hasName && !hasEmail && !hasImage) {
    return c.json({ error: 'invalid_profile', message: 'Provide a name, email, or photo to update.' }, 400);
  }

  let nextName = session.user.name;
  if (hasName) {
    if (typeof body.name !== 'string' || !body.name.trim()) {
      return c.json({ error: 'invalid_name', message: 'Enter your name.' }, 400);
    }
    nextName = body.name.trim().slice(0, 80);
  }

  let nextEmail = session.user.email;
  if (hasEmail) {
    if (typeof body.email !== 'string') {
      return c.json({ error: 'invalid_email', message: 'Enter a valid email address.' }, 400);
    }
    const candidate = body.email.trim().toLowerCase().slice(0, 160);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidate)) {
      return c.json({ error: 'invalid_email', message: 'Enter a valid email address.' }, 400);
    }
    if (candidate !== session.user.email.trim().toLowerCase()) {
      const taken = await c.env.DB.prepare('SELECT "id" FROM "user" WHERE lower("email") = ? AND "id" != ?')
        .bind(candidate, session.user.id)
        .first<{ id: string }>();
      if (taken) {
        return c.json({ error: 'email_taken', message: 'That email is already in use.' }, 409);
      }
    }
    nextEmail = candidate;
  }

  let nextImage = session.user.image;
  if (hasImage) {
    const validated = validateProfileImage(body.image);
    if (!validated.ok) {
      return c.json({ error: 'invalid_image', message: validated.message }, 400);
    }
    nextImage = validated.value;
  }

  await c.env.DB.prepare('UPDATE "user" SET "name" = ?, "email" = ?, "image" = ?, "updatedAt" = ? WHERE "id" = ?')
    .bind(nextName, nextEmail, nextImage, new Date().toISOString(), session.user.id)
    .run();

  return c.json({
    user: {
      id: session.user.id,
      email: nextEmail,
      name: nextName,
      image: nextImage,
    },
  });
});

app.get('/v1/auth/desktop/start', async (c) => {
  const session = await checkSession(c.req.raw, c.env);
  if (!session.ok) {
    const url = new URL(c.req.url);
    const login = new URLSearchParams({ next: `${url.pathname}${url.search}` });
    // The phone app already asked which provider to use, so the login page goes straight to it.
    const provider = c.req.query('provider');
    if (provider) login.set('provider', provider);
    return c.redirect(`/login?${login}`);
  }
  const redirectUri = c.req.query('redirect_uri') ?? '';
  const state = c.req.query('state') ?? '';
  const codeChallenge = c.req.query('code_challenge');
  const code = await createDeviceCode(c.env, {
    userId: session.user.id,
    redirectUri,
    ...(codeChallenge ? { codeChallenge } : {}),
  });
  const target = new URL(redirectUri);
  target.searchParams.set('code', code);
  if (state) target.searchParams.set('state', state);
  return c.redirect(target.toString());
});

async function readBody<T extends Record<string, unknown>>(c: { req: { json: <U>() => Promise<U> } }): Promise<Partial<T>> {
  return c.req.json<Partial<T>>().catch(() => ({} as Partial<T>));
}

app.post('/v1/auth/desktop/exchange', async (c) => {
  const body = await readBody<{ code: string; codeVerifier: string; code_verifier: string }>(c);
  const result = await exchangeDeviceCode(c.env, {
    code: body.code ?? '',
    codeVerifier: body.codeVerifier ?? body.code_verifier,
    userAgent: c.req.header('user-agent'),
  });
  return c.json(result);
});

// ---------------------------------------------------------------- Authenticated API (/v1/* & /token)

async function requireUser(c: { req: { raw: Request }; env: Env; set: (k: 'user', v: AuthedUser) => void }, next: () => Promise<void>) {
  const session = await checkSession(c.req.raw, c.env);
  if (!session.ok) {
    return new Response(
      JSON.stringify({
        error: 'unauthorized',
        message: 'Sign in at /login or send Authorization: Bearer <session-token>.',
      }),
      { status: 401, headers: { 'content-type': 'application/json' } },
    );
  }
  c.set('user', session.user);
  await next();
}

app.use('/token', requireUser);
app.use('/v1/tasks/*', requireUser);
app.use('/v1/tasks', requireUser);
app.use('/v1/chatgpt/*', requireUser);
app.use('/v1/chatgpt', requireUser);
app.use('/v1/onepassword/*', requireUser);
app.use('/v1/onepassword', requireUser);
app.use('/v1/vault/*', requireUser);
app.use('/v1/vault', requireUser);
app.use('/v1/inputs/*', requireUser);
app.use('/v1/inputs', requireUser);
app.use('/v1/secrets/*', requireUser);
app.use('/v1/secrets', requireUser);
app.use('/v1/settings/*', requireUser);
app.use('/v1/settings', requireUser);
app.use('/v1/voice-profile/*', requireUser);
app.use('/v1/voice-profile', requireUser);
app.use('/v1/computers/*', requireUser);
app.use('/v1/computers', requireUser);
app.use('/v1/tvs/*', requireUser);
app.use('/v1/tvs', requireUser);
app.use('/v1/sessions/*', requireUser);
app.use('/v1/memory/*', requireUser);
app.use('/v1/memory', requireUser);
app.use('/v1/confirmations/*', requireUser);
app.use('/v1/confirmations', requireUser);
app.use('/v1/idempotency/*', requireUser);
app.use('/v1/live/*', requireUser);
app.use('/v1/dictation/*', requireUser);
app.use('/v1/chat/*', requireUser);
app.use('/v1/proactive/*', requireUser);
app.use('/v1/proactive', requireUser);
app.use('/v1/world/status', requireUser);
app.use('/v1/email/*', requireUser);
app.use('/v1/mcp/connections/*', requireUser);
app.use('/v1/mcp/connections', requireUser);
app.use('/v1/push/*', requireUser);
app.use('/v1/tools/*', requireUser);
app.use('/v1/agent/*', requireUser);
app.use('/v1/billing/summary', requireUser);
app.use('/v1/billing/telemetry', requireUser);
app.use('/v1/billing/checkout', requireUser);
app.use('/v1/billing/portal', requireUser);
app.use('/v1/billing/legacy-keys', requireUser);
app.use('/v1/billing/machine/*', requireUser);

// ---------------------------------------------------------------- SaaS Billing & Stripe Metering

app.get('/v1/billing/summary', async (c) => {
  const user = c.get('user');
  const summary = await getBillingSummary(c.env.DB, user.id);
  return c.json({ billing: summary });
});

app.get('/v1/billing/telemetry', async (c) => {
  const user = c.get('user');
  const daysParam = Number(c.req.query('days') ?? '7');
  const days = Number.isFinite(daysParam) ? daysParam : 7;
  const telemetry = await getUserUsageTelemetry(c.env.DB, user.id, { days });
  return c.json({ telemetry });
});

app.delete('/v1/billing/legacy-keys', async (c) => {
  const user = c.get('user');
  const cleared = await clearLegacyUserSecrets(c.env.DB, user.id);
  const summary = await getBillingSummary(c.env.DB, user.id);
  return c.json({ ok: true, cleared, billing: summary });
});

app.post('/v1/billing/checkout', async (c) => {
  const user = c.get('user');
  const body = await readBody<{ successUrl?: string; cancelUrl?: string }>(c);
  const origin = (c.env.BETTER_AUTH_URL?.trim() || new URL(c.req.url).origin).replace(/\/+$/, '');
  const successUrl =
    typeof body.successUrl === 'string' && body.successUrl.startsWith('http')
      ? body.successUrl
      : `${origin}/settings?billing=success`;
  const cancelUrl =
    typeof body.cancelUrl === 'string' && body.cancelUrl.startsWith('http')
      ? body.cancelUrl
      : `${origin}/settings?billing=canceled`;

  const result = await startSubscriptionCheckout(c.env, {
    userId: user.id,
    email: user.email,
    name: user.name,
    successUrl,
    cancelUrl,
  });
  return c.json(result);
});

app.post('/v1/billing/portal', async (c) => {
  const user = c.get('user');
  const body = await readBody<{ returnUrl?: string }>(c);
  const origin = (c.env.BETTER_AUTH_URL?.trim() || new URL(c.req.url).origin).replace(/\/+$/, '');
  const returnUrl =
    typeof body.returnUrl === 'string' && body.returnUrl.startsWith('http')
      ? body.returnUrl
      : `${origin}/settings`;

  const result = await startBillingPortal(c.env, {
    userId: user.id,
    returnUrl,
  });
  return c.json(result);
});

app.post('/v1/billing/webhook', async (c) => {
  const rawBody = await c.req.text();
  const signature = c.req.header('stripe-signature');
  const result = await processStripeWebhook(c.env, rawBody, signature);

  if (!result.duplicate && result.userId) {
    if (result.shouldProvisionMachine) {
      scheduleWaitUntil(
        c,
        ensureUserFlyMachine(c.env, result.userId, {
          createWorkerToken: createWorkerSessionToken,
        }),
      );
    } else if (result.shouldSuspendMachine) {
      scheduleWaitUntil(
        c,
        Promise.all([
          flushPendingUsageToStripe(c.env, { userId: result.userId }).catch(() => {}),
          suspendUserFlyMachine(c.env, result.userId).catch(() => {}),
        ]),
      );
    }
  }

  return c.json(result);
});

app.post('/v1/billing/meter/flush', async (c) => {
  const cronSecret = c.env.BILLING_CRON_SECRET?.trim();
  const providedSecret = c.req.header('x-billing-cron-secret')?.trim();
  if (cronSecret && providedSecret && providedSecret === cronSecret) {
    const body = await readBody<{ userId?: string; batchSize?: number }>(c);
    const res = await flushPendingUsageToStripe(c.env, {
      ...(typeof body.userId === 'string' && body.userId.trim() ? { userId: body.userId.trim() } : {}),
      ...(typeof body.batchSize === 'number' ? { batchSize: body.batchSize } : {}),
    });
    return c.json(res);
  }

  const session = await checkSession(c.req.raw, c.env);
  if (!session.ok) {
    return c.json({ error: 'unauthorized', message: 'Sign in or provide valid cron secret.' }, 401);
  }
  const res = await flushPendingUsageToStripe(c.env, { userId: session.user.id });
  return c.json(res);
});

app.post('/v1/billing/machine/provision', async (c) => {
  const user = c.get('user');
  await assertHostedEntitlement(c.env.DB, user.id, 1);
  const result = await ensureUserFlyMachine(c.env, user.id, {
    createWorkerToken: createWorkerSessionToken,
  });
  return c.json(result, result.provisioned ? 200 : 503);
});

// --- Tasks (delegated through per-user TaskCoordinator Durable Object) ---

function taskStub(env: Env, userId: string): DurableObjectStub {
  return env.TASKS.get(env.TASKS.idFromName(`user:${userId}`));
}

interface RawTaskRow {
  id: string;
  sessionId: string;
  title: string | null;
  description: string;
  status: string;
  target: string;
  computerId: string | null;
  sandboxId: string | null;
  commandId: string | null;
  runner: string;
  model: string | null;
  urgency: string;
  result: string | null;
  stdout: string;
  stderr: string;
  stepsJson: string | null;
  toolsUsedJson: string | null;
  durationMs: number | null;
  usageJson: string | null;
  exitCode: number | null;
  error: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  updatedAt: number;
}

const TASK_SELECT_COLUMNS =
  'id, session_id as sessionId, title, description, status, target, computer_id as computerId, ' +
  'sandbox_id as sandboxId, command_id as commandId, runner, model, urgency, result, stdout, stderr, ' +
  'steps_json as stepsJson, tools_used_json as toolsUsedJson, duration_ms as durationMs, usage_json as usageJson, ' +
  'exit_code as exitCode, error, created_at as createdAt, started_at as startedAt, finished_at as finishedAt, updated_at as updatedAt';

const TASK_SUMMARY_COLUMNS =
  "id, session_id as sessionId, title, description, status, target, computer_id as computerId, " +
  "sandbox_id as sandboxId, command_id as commandId, runner, model, urgency, '' as result, '' as stdout, '' as stderr, " +
  "steps_json as stepsJson, tools_used_json as toolsUsedJson, duration_ms as durationMs, usage_json as usageJson, " +
  "exit_code as exitCode, error, created_at as createdAt, started_at as startedAt, finished_at as finishedAt, updated_at as updatedAt";

const TASK_LEGACY_SELECT_COLUMNS =
  "id, session_id as sessionId, null as title, description, status, target, computer_id as computerId, " +
  "sandbox_id as sandboxId, command_id as commandId, runner, model, urgency, '' as result, stdout, stderr, " +
  "'[]' as stepsJson, '[]' as toolsUsedJson, null as durationMs, null as usageJson, " +
  'exit_code as exitCode, error, created_at as createdAt, started_at as startedAt, finished_at as finishedAt, updated_at as updatedAt';

async function fetchTaskList(
  env: Env,
  userId: string,
  opts: { limit: number; summary?: boolean },
) {
  const columns = opts.summary ? TASK_SUMMARY_COLUMNS : TASK_SELECT_COLUMNS;
  let results: RawTaskRow[] = [];
  try {
    const res = await env.DB.prepare(
      `select ${columns} from tasks where user_id = ? order by created_at desc limit ?`,
    )
      .bind(userId, opts.limit)
      .all<RawTaskRow>();
    results = res.results ?? [];
  } catch {
    const res = await env.DB.prepare(
      `select ${TASK_LEGACY_SELECT_COLUMNS} from tasks where user_id = ? order by created_at desc limit ?`,
    )
      .bind(userId, opts.limit)
      .all<RawTaskRow>();
    results = res.results ?? [];
  }
  const taskIds = results.map((r) => r.id);
  const [artifactsByTask, runtimeByTask] = await Promise.all([
    listArtifactCountsByTask(env, userId, taskIds).catch(() => new Map<string, TaskArtifactSummary[]>()),
    listTaskRuntimeStatesByTaskIds(env, userId, taskIds).catch(() => new Map<string, TaskRuntimeState>()),
  ]);
  return results.map((row) =>
    serializeTaskRow(row, artifactsByTask.get(row.id) ?? [], runtimeByTask.get(row.id) ?? null),
  );
}

function serializeTaskRow(
  row: RawTaskRow,
  artifacts: TaskArtifactSummary[] = [],
  runtimeState?: TaskRuntimeState | null,
  extras?: { updates?: TaskUpdateItem[]; inputs?: InputRequestView[] },
) {
  let steps = parseStoredSteps(row.stepsJson);
  let toolsUsed = parseStoredStringList(row.toolsUsedJson);
  let result = row.result ?? '';
  let usage = parseStoredUsage(row.usageJson) ?? null;

  if (!result && row.stdout) {
    const parsed = parseTaskStream(row.stdout);
    result = parsed.result;
    if (steps.length === 0 && parsed.steps.length > 0) steps = parsed.steps;
    if (toolsUsed.length === 0 && parsed.toolsUsed.length > 0) toolsUsed = parsed.toolsUsed;
    if (!usage && parsed.usage) usage = parsed.usage;
  }

  const effectiveStatus = resolveEffectiveTaskStatus(row.status, runtimeState);

  return {
    id: row.id,
    sessionId: row.sessionId,
    title: deriveTaskTitle(row.description, row.title),
    description: row.description,
    status: effectiveStatus,
    target: row.target === 'computer' ? 'computer' : 'cloud',
    computerId: row.computerId,
    sandboxId: row.sandboxId,
    commandId: row.commandId,
    runner: row.runner,
    model: row.model,
    urgency: row.urgency,
    result,
    stdout: row.stdout,
    stderr: row.stderr,
    steps,
    toolsUsed,
    artifacts,
    pauseKind: effectiveStatus === 'paused' ? (runtimeState?.pauseKind ?? null) : null,
    pauseMessage: effectiveStatus === 'paused' ? (runtimeState?.pauseMessage ?? null) : null,
    pauseInputRequestId: effectiveStatus === 'paused' ? (runtimeState?.pauseInputRequestId ?? null) : null,
    pausedAt: effectiveStatus === 'paused' ? (runtimeState?.pausedAt ?? null) : null,
    resumeCount: runtimeState?.resumeCount ?? 0,
    ...(extras?.updates ? { updates: extras.updates } : {}),
    ...(extras?.inputs ? { inputs: extras.inputs } : {}),
    durationMs:
      row.durationMs ??
      (row.startedAt && row.finishedAt ? Math.max(0, row.finishedAt - row.startedAt) : null),
    usage,
    exitCode: row.exitCode,
    error: row.error,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    updatedAt: row.updatedAt,
  };
}

app.get('/v1/tasks', async (c) => {
  const user = c.get('user');
  const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 30), 1), 100);
  const summary = c.req.query('summary') === '1' || c.req.query('summary') === 'true';
  const tasks = await fetchTaskList(c.env, user.id, { limit, summary });
  return c.json({ tasks });
});

app.get('/v1/tasks/:id', async (c) => {
  const user = c.get('user');
  const taskId = c.req.param('id');
  let row: RawTaskRow | null = null;
  try {
    row = await c.env.DB.prepare(
      `select ${TASK_SELECT_COLUMNS} from tasks where id = ? and user_id = ?`,
    )
      .bind(taskId, user.id)
      .first<RawTaskRow>();
  } catch {
    row = await c.env.DB.prepare(
      `select ${TASK_LEGACY_SELECT_COLUMNS} from tasks where id = ? and user_id = ?`,
    )
      .bind(taskId, user.id)
      .first<RawTaskRow>();
  }
  if (!row) return c.json({ error: 'not_found' }, 404);
  const [artifacts, runtimeMap, updates, inputs] = await Promise.all([
    listTaskArtifacts(c.env, user.id, taskId).catch(() => [] as TaskArtifactSummary[]),
    listTaskRuntimeStatesByTaskIds(c.env, user.id, [taskId]).catch(() => new Map<string, TaskRuntimeState>()),
    listTaskUpdates(c.env, user.id, taskId).catch(() => [] as TaskUpdateItem[]),
    listInputRequests(c.env, user.id, { taskId, limit: 20 }).catch(() => [] as InputRequestView[]),
  ]);
  return c.json({
    task: serializeTaskRow(row, artifacts, runtimeMap.get(taskId) ?? null, { updates, inputs }),
  });
});

app.get('/v1/tasks/:id/vnc/ws', async (c) => {
  const user = c.get('user');
  const taskId = c.req.param('id');
  const row = await c.env.DB.prepare(
    'select id, target, status from tasks where id = ? and user_id = ?',
  )
    .bind(taskId, user.id)
    .first<{ id: string; target: string; status: string }>();
  if (!row) return c.json({ error: 'not_found' }, 404);
  if (row.target !== 'cloud' && row.target !== 'boat') {
    return c.json({ error: 'unsupported_target', message: 'Live preview is only available for cloud tasks.' }, 400);
  }
  const active =
    row.status === 'queued' ||
    row.status === 'provisioning' ||
    row.status === 'running' ||
    row.status === 'paused';
  if (!active) {
    return c.json({ error: 'task_not_active', message: 'Task is no longer running.' }, 409);
  }
  const doUrl = new URL('https://tasks.internal/vnc/viewer');
  doUrl.searchParams.set('taskId', taskId);
  doUrl.searchParams.set('userId', user.id);
  return taskStub(c.env, user.id).fetch(new Request(doUrl.toString(), c.req.raw));
});

async function findLiveCloudTask(env: Env, userId: string, taskId: string) {
  const row = await env.DB.prepare('select target, status from tasks where id = ? and user_id = ?')
    .bind(taskId, userId)
    .first<{ target: string; status: string }>();
  if (!row) return { error: 'not_found', status: 404 } as const;
  if (row.target === 'computer' || !isTaskScreenLive(row.status)) return { error: 'not_live', status: 409 } as const;
  return null;
}

app.post('/v1/tasks/:id/screen/ticket', async (c) => {
  const user = c.get('user');
  const taskId = c.req.param('id');
  const problem = await findLiveCloudTask(c.env, user.id, taskId);
  if (problem) return c.json({ error: problem.error }, problem.status);
  const [ticket, iceServers] = await Promise.all([
    mintScreenTicket(c.env, user.id, taskId),
    resolveWebRtcIceServers(c.env),
  ]);
  if (!ticket) return c.json({ error: 'not_configured' }, 503);
  const enc = encodeURIComponent(ticket);
  return c.json({
    path: `/v1/screen/ws?ticket=${enc}`,
    rtcPath: `/v1/screen/rtc?ticket=${enc}`,
    iceServers,
    serverUrl: new URL(c.req.url).origin,
  });
});

/** Outside `requireUser`: the ticket is the sign-in. */
app.get('/v1/screen/ws', async (c) => {
  const pass = await verifyScreenTicket(c.env, c.req.query('ticket') ?? '');
  if (!pass) return c.json({ error: 'invalid_ticket' }, 401);
  const doUrl = new URL('https://tasks.internal/vnc/viewer');
  doUrl.searchParams.set('taskId', pass.taskId);
  doUrl.searchParams.set('userId', pass.userId);
  return taskStub(c.env, pass.userId).fetch(new Request(doUrl.toString(), c.req.raw));
});

/** WebRTC signaling WebSocket for low-latency H.264 live screen (same ticket auth as VNC). */
app.get('/v1/screen/rtc', async (c) => {
  const pass = await verifyScreenTicket(c.env, c.req.query('ticket') ?? '');
  if (!pass) return c.json({ error: 'invalid_ticket' }, 401);
  const doUrl = new URL('https://tasks.internal/rtc/viewer');
  doUrl.searchParams.set('taskId', pass.taskId);
  doUrl.searchParams.set('userId', pass.userId);
  return taskStub(c.env, pass.userId).fetch(new Request(doUrl.toString(), c.req.raw));
});

/** The live screen as one picture, for the iPhone app. `seen` is the version it already shows. */
app.get('/v1/tasks/:id/screen', async (c) => {
  const user = c.get('user');
  const taskId = c.req.param('id');
  const problem = await findLiveCloudTask(c.env, user.id, taskId);
  if (problem) return c.json({ error: problem.error }, problem.status);
  const params = new URLSearchParams({ taskId, seen: c.req.query('seen') ?? '' });
  return taskStub(c.env, user.id).fetch(`https://tasks.internal/screen/frame?${params}`);
});

app.get('/v1/tasks/:id/updates', async (c) => {
  const user = c.get('user');
  const taskId = c.req.param('id');
  const exists = await c.env.DB.prepare('select id from tasks where id = ? and user_id = ?')
    .bind(taskId, user.id)
    .first();
  if (!exists) return c.json({ error: 'not_found' }, 404);
  const updates = await listTaskUpdates(c.env, user.id, taskId);
  return c.json({ updates });
});

app.get('/v1/tasks/:id/artifacts', async (c) => {
  const user = c.get('user');
  const taskId = c.req.param('id');
  const exists = await c.env.DB.prepare('select id from tasks where id = ? and user_id = ?')
    .bind(taskId, user.id)
    .first();
  if (!exists) return c.json({ error: 'not_found' }, 404);
  const artifacts = await listTaskArtifacts(c.env, user.id, taskId);
  return c.json({ artifacts });
});

app.get('/v1/tasks/:id/artifacts/:artifactId', async (c) => {
  const user = c.get('user');
  const artifact = await getTaskArtifact(c.env, user.id, c.req.param('id'), c.req.param('artifactId'));
  if (!artifact) return c.json({ error: 'not_found' }, 404);
  return c.json({ artifact });
});

app.get('/v1/tasks/:id/artifacts/:artifactId/raw', async (c) => {
  const user = c.get('user');
  const raw = await getTaskArtifactRaw(c.env, user.id, c.req.param('id'), c.req.param('artifactId'));
  if (!raw) return c.json({ error: 'not_found' }, 404);
  const download = c.req.query('download') === '1' || c.req.query('download') === 'true';
  const disposition = download ? 'attachment' : 'inline';
  const body = raw.bytes.buffer.slice(
    raw.bytes.byteOffset,
    raw.bytes.byteOffset + raw.bytes.byteLength,
  ) as ArrayBuffer;
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': raw.mimeType,
      'content-disposition': `${disposition}; filename="${raw.filename.replace(/"/g, '')}"`,
      'content-length': String(raw.sizeBytes),
      'cache-control': 'private, max-age=3600',
      'x-content-type-options': 'nosniff',
    },
  });
});

app.post('/v1/tasks', async (c) => {
  const user = c.get('user');
  const body = await readBody<{
    description: string;
    title: string;
    target: 'cloud' | 'computer' | 'boat';
    computerId: string;
    model: string;
    sessionId: string;
    timeoutSeconds: number;
    urgency: 'routine' | 'urgent' | 'context_only';
    inputNames?: string[];
  }>(c);

  if (typeof body.description !== 'string' || !body.description.trim()) {
    return c.json({ error: 'invalid_request', message: 'description is required' }, 400);
  }
  const target: 'cloud' | 'computer' = body.target === 'computer' ? 'computer' : 'cloud';
  if (target === 'cloud') {
    await assertHostedEntitlement(c.env.DB, user.id, EEVEE_PLAN.rates.flyMachinePerMinute);
  }
  const serverOrigin = new URL(c.req.url).origin;
  return taskStub(c.env, user.id).fetch('https://task-coordinator/tasks', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      userId: user.id,
      description: body.description.trim(),
      title: typeof body.title === 'string' && body.title.trim() ? body.title.trim() : undefined,
      target,
      computerId: body.computerId,
      model: body.model,
      sessionId: body.sessionId,
      timeoutSeconds: body.timeoutSeconds,
      urgency: body.urgency,
      ...(Array.isArray(body.inputNames) ? { inputNames: body.inputNames } : {}),
      serverOrigin,
    }),
  });
});

app.post('/v1/tasks/:id/pause', async (c) => {
  const user = c.get('user');
  const body = await readBody<{ message?: string; reason?: string }>(c);
  return taskStub(c.env, user.id).fetch('https://task-coordinator/pause', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      userId: user.id,
      taskId: c.req.param('id'),
      kind: 'user',
      message: typeof body.message === 'string' ? body.message : typeof body.reason === 'string' ? body.reason : undefined,
      notify: false,
    }),
  });
});

app.post('/v1/tasks/:id/resume', async (c) => {
  const user = c.get('user');
  const body = await readBody<{ message?: string; inputNames?: string[]; timeoutSeconds?: number }>(c);
  const serverOrigin = new URL(c.req.url).origin;
  return taskStub(c.env, user.id).fetch('https://task-coordinator/resume', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      userId: user.id,
      taskId: c.req.param('id'),
      ...(typeof body.message === 'string' ? { message: body.message } : {}),
      ...(Array.isArray(body.inputNames) ? { inputNames: body.inputNames } : {}),
      ...(typeof body.timeoutSeconds === 'number' ? { timeoutSeconds: body.timeoutSeconds } : {}),
      serverOrigin,
    }),
  });
});

app.post('/v1/tasks/:id/cancel', async (c) => {
  const user = c.get('user');
  return taskStub(c.env, user.id).fetch('https://task-coordinator/cancel', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId: user.id, taskId: c.req.param('id') }),
  });
});

// --- Secure Input Requests (adapted from handlemotion/dorks) ---

app.get('/v1/inputs', async (c) => {
  const user = c.get('user');
  const taskId = c.req.query('taskId')?.trim() || undefined;
  const pendingOnly = c.req.query('pending') === '1' || c.req.query('pending') === 'true';
  const [inputs, available] = await Promise.all([
    listInputRequests(c.env, user.id, { ...(taskId ? { taskId } : {}), pendingOnly, limit: 30 }),
    listAvailableInputNames(c.env, user.id, taskId),
  ]);
  return c.json({ inputs, availableNames: available.map((a) => a.name) });
});

app.post('/v1/inputs', async (c) => {
  const user = c.get('user');
  const body = await readBody<{
    title?: string;
    description?: string | null;
    fields?: unknown;
    link?: unknown;
    taskId?: string | null;
    sessionId?: string | null;
  }>(c);
  const req = await createInputRequest(c.env, user.id, {
    title: typeof body.title === 'string' ? body.title : '',
    description: typeof body.description === 'string' ? body.description : null,
    fields: body.fields,
    link: body.link,
    taskId: typeof body.taskId === 'string' ? body.taskId : null,
    sessionId: typeof body.sessionId === 'string' ? body.sessionId : 'web-chat',
  });
  await broadcastInputRequestUpdated(c.env, user.id, req);
  return c.json({ request: req }, 201);
});

app.post('/v1/inputs/:requestId', async (c) => {
  const user = c.get('user');
  const body = await readBody<{
    values?: unknown;
    dismiss?: unknown;
    saveToVault?: unknown;
    saveTitle?: unknown;
    approvePayment?: unknown;
    cardName?: unknown;
  }>(c);
  const result = await answerInputRequest(c.env, user.id, c.req.param('requestId'), body);
  await broadcastInputRequestUpdated(c.env, user.id, result.request);

  // If this secure input or payment approval belonged to a paused task, automatically resume it!
  let resumed = false;
  if (result.request.taskId) {
    const payment = result.request.payment;
    const refsList = result.names.map((n) => `{{secret:${n}}}`).join(', ');
    const resumeMsg = payment
      ? result.status === 'provided'
        ? `User approved payment of ${payment.amount} at ${payment.merchant}${
            result.approvedCard
              ? ` using saved Vault card "${result.approvedCard.title}"${result.approvedCard.last4 ? ` (•••• ${result.approvedCard.last4})` : ''}`
              : ''
          }. Fill the checkout form using blind refs (${refsList}) and complete the purchase without reading or printing raw card values.`
        : `User declined the payment of ${payment.amount} at ${payment.merchant}. Do not charge any card; acknowledge briefly and stop.`
      : result.status === 'provided'
        ? `User provided secure input "${result.request.title}" (available as ${refsList}).`
        : `User dismissed the secure input request "${result.request.title}".`;
    const serverOrigin = new URL(c.req.url).origin;
    const resumeRes = await taskStub(c.env, user.id)
      .fetch('https://task-coordinator/resume', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          userId: user.id,
          taskId: result.request.taskId,
          message: resumeMsg,
          serverOrigin,
        }),
      })
      .catch(() => null);
    resumed = Boolean(resumeRes?.ok);
  }

  return c.json({ ...result, resumed });
});

// --- Scoped Task-Runtime Callbacks (authenticated via per-task HMAC bearer token) ---

app.post('/v1/task-runtime/:taskId/update', async (c) => {
  const taskId = c.req.param('taskId');
  const auth = await authenticateTaskRuntimeRequest(c.env, c.req.header('authorization'), taskId);
  if (!auth) return c.json({ error: 'unauthorized' }, 401);

  const body = await readBody<{ message?: string; kind?: string }>(c);
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (!message) return c.json({ error: 'invalid_request', message: 'message is required' }, 400);

  await c.env.DB.prepare('update tasks set updated_at = ? where id = ? and user_id = ?')
    .bind(Date.now(), taskId, auth.userId)
    .run()
    .catch(() => {});

  const update = await appendTaskUpdate(c.env, auth.userId, taskId, {
    kind: 'progress',
    message,
  });

  await broadcastTaskUpdated(c.env, auth.userId, { taskId, status: 'running' });

  return c.json({ ok: true, update });
});

app.post('/v1/task-runtime/:taskId/heartbeat', async (c) => {
  const taskId = c.req.param('taskId');
  const auth = await authenticateTaskRuntimeRequest(c.env, c.req.header('authorization'), taskId);
  if (!auth) return c.json({ error: 'unauthorized' }, 401);

  const now = Date.now();
  await c.env.DB.prepare('update tasks set updated_at = ? where id = ? and user_id = ?')
    .bind(now, taskId, auth.userId)
    .run()
    .catch(() => {});

  return c.json({ ok: true, at: now });
});

app.post('/v1/task-runtime/:taskId/artifacts', async (c) => {
  const taskId = c.req.param('taskId');
  const auth = await authenticateTaskRuntimeRequest(c.env, c.req.header('authorization'), taskId);
  if (!auth) return c.json({ error: 'unauthorized' }, 401);

  const body = await readBody<{
    id?: string;
    kind?: string;
    title?: string;
    summary?: string;
    mimeType?: string;
    sizeBytes?: number;
    content?: string;
    sendToChat?: boolean;
    caption?: string;
  }>(c);
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  const content = typeof body.content === 'string' ? body.content : '';
  if (!title || !content) {
    return c.json({ error: 'invalid_request', message: 'title and content are required' }, 400);
  }

  const callKey =
    (typeof body.id === 'string' && body.id.trim()) ||
    `rt-${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const rawKind = typeof body.kind === 'string' ? body.kind.trim().toLowerCase() : '';
  const kind = normalizeArtifactKind(rawKind);
  const mimeType =
    (typeof body.mimeType === 'string' && body.mimeType.trim()) ||
    (rawKind === 'pdf' || title.toLowerCase().endsWith('.pdf') ? 'application/pdf' : undefined);

  let saved: TaskArtifactSummary | null;
  try {
    saved = await saveTaskArtifact(c.env, auth.userId, taskId, {
      callKey,
      kind,
      title,
      summary: typeof body.summary === 'string' ? body.summary : '',
      ...(mimeType ? { mimeType } : {}),
      ...(typeof body.sizeBytes === 'number' ? { sizeBytes: body.sizeBytes } : {}),
      content,
    });
  } catch (err) {
    return c.json(
      { error: 'invalid_request', message: err instanceof Error ? err.message : 'Could not save artifact.' },
      400,
    );
  }

  if (!saved) {
    return c.json({ error: 'invalid_request', message: 'Artifact could not be saved.' }, 400);
  }

  let sentToChat = false;
  if (body.sendToChat === true) {
    const caption = typeof body.caption === 'string' ? body.caption.trim() : '';
    if (saved.kind === 'image') {
      await postEeveeChatMessage(c.env, auth.userId, caption, {
        id: `task-artifact:${taskId}:${saved.id}`,
        images: [
          {
            id: saved.id,
            title: saved.title,
            ...(saved.mimeType ? { mimeType: saved.mimeType } : {}),
            taskId,
            artifactId: saved.id,
          },
        ],
      });
      sentToChat = true;
    } else {
      await postEeveeChatMessage(c.env, auth.userId, caption, {
        id: `task-artifact:${taskId}:${saved.id}`,
        files: [
          {
            id: saved.id,
            title: saved.title,
            mimeType: saved.mimeType || 'application/octet-stream',
            ...(typeof saved.sizeBytes === 'number' ? { sizeBytes: saved.sizeBytes } : {}),
            taskId,
            artifactId: saved.id,
          },
        ],
      });
      sentToChat = true;
    }
  }

  await broadcastTaskUpdated(c.env, auth.userId, { taskId, status: 'running' });
  return c.json({ ok: true, callKey, kind: saved.kind, title: saved.title, artifact: saved, sentToChat }, 201);
});

app.post('/v1/task-runtime/:taskId/pause', async (c) => {
  const taskId = c.req.param('taskId');
  const auth = await authenticateTaskRuntimeRequest(c.env, c.req.header('authorization'), taskId);
  if (!auth) return c.json({ error: 'unauthorized' }, 401);

  const body = await readBody<{
    message?: string;
    kind?: 'action' | 'input';
    checkpoint?: string;
    nextStep?: string;
    inputRequestId?: string;
  }>(c);
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (!message) return c.json({ error: 'invalid_request', message: 'message is required' }, 400);

  return taskStub(c.env, auth.userId).fetch('https://task-coordinator/pause', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      userId: auth.userId,
      taskId,
      message,
      kind: body.kind === 'input' ? 'input' : 'action',
      ...(typeof body.checkpoint === 'string' ? { checkpoint: body.checkpoint } : {}),
      ...(typeof body.nextStep === 'string' ? { nextStep: body.nextStep } : {}),
      ...(typeof body.inputRequestId === 'string' ? { inputRequestId: body.inputRequestId } : {}),
      notify: true,
    }),
  });
});

app.post('/v1/task-runtime/:taskId/inputs', async (c) => {
  const taskId = c.req.param('taskId');
  const auth = await authenticateTaskRuntimeRequest(c.env, c.req.header('authorization'), taskId);
  if (!auth) return c.json({ error: 'unauthorized' }, 401);

  const body = await readBody<{
    title?: string;
    description?: string | null;
    fields?: unknown;
    link?: unknown;
    checkpoint?: string;
    pause?: boolean;
  }>(c);

  const taskRow = await c.env.DB.prepare('select session_id as sessionId from tasks where id = ? and user_id = ?')
    .bind(taskId, auth.userId)
    .first<{ sessionId: string }>()
    .catch(() => null);

  const req = await createInputRequest(c.env, auth.userId, {
    title: typeof body.title === 'string' ? body.title : '',
    description: typeof body.description === 'string' ? body.description : null,
    fields: body.fields,
    link: body.link,
    taskId,
    sessionId: taskRow?.sessionId ?? 'web-chat',
  });
  await broadcastInputRequestUpdated(c.env, auth.userId, req);

  if (body.pause !== false) {
    const pauseMessage = req.title;
    await taskStub(c.env, auth.userId).fetch('https://task-coordinator/pause', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        userId: auth.userId,
        taskId,
        kind: 'input',
        message: pauseMessage,
        inputRequestId: req.id,
        ...(typeof body.checkpoint === 'string' ? { checkpoint: body.checkpoint } : {}),
        notify: true,
      }),
    });
  }

  return c.json({ ok: true, request: req }, 201);
});

app.post('/v1/task-runtime/:taskId/payment-approval', async (c) => {
  const taskId = c.req.param('taskId');
  const auth = await authenticateTaskRuntimeRequest(c.env, c.req.header('authorization'), taskId);
  if (!auth) return c.json({ error: 'unauthorized' }, 401);

  const body = await readBody<{
    merchant?: string;
    merchantUrl?: string | null;
    checkoutUrl?: string | null;
    amount?: string;
    description?: string | null;
    metaLabel?: string | null;
    metaSublabel?: string | null;
    items?: unknown;
    ctaVerb?: string | null;
    cardName?: string | null;
    paymentGrantId?: string | null;
    checkpoint?: string;
    pause?: boolean;
  }>(c);

  const taskRow = await c.env.DB.prepare('select session_id as sessionId from tasks where id = ? and user_id = ?')
    .bind(taskId, auth.userId)
    .first<{ sessionId: string }>()
    .catch(() => null);

  // A new charge means the last one is over, even if nobody said how it ended.
  const earlier = await getUnsettledPayment(c.env, auth.userId, taskId).catch(() => null);

  const req = await createPaymentApprovalRequest(c.env, auth.userId, {
    merchant: typeof body.merchant === 'string' ? body.merchant : '',
    merchantUrl: typeof body.merchantUrl === 'string' ? body.merchantUrl : null,
    checkoutUrl: typeof body.checkoutUrl === 'string' ? body.checkoutUrl : null,
    amount: typeof body.amount === 'string' ? body.amount : '',
    description: typeof body.description === 'string' ? body.description : null,
    metaLabel: typeof body.metaLabel === 'string' ? body.metaLabel : null,
    metaSublabel: typeof body.metaSublabel === 'string' ? body.metaSublabel : null,
    items: body.items,
    ctaVerb: typeof body.ctaVerb === 'string' ? body.ctaVerb : null,
    cardName: typeof body.cardName === 'string' ? body.cardName : null,
    paymentGrantId: typeof body.paymentGrantId === 'string' ? body.paymentGrantId : null,
    taskId,
    sessionId: taskRow?.sessionId ?? 'web-chat',
  });
  if (earlier) {
    const closed = await markPaymentUnconfirmed(c.env, auth.userId, taskId, earlier.requestId).catch(() => null);
    if (closed) await broadcastInputRequestUpdated(c.env, auth.userId, closed);
  }
  await broadcastInputRequestUpdated(c.env, auth.userId, req);

  if (body.pause !== false) {
    const p = req.payment!;
    const pauseMessage = `Approve ${p.amount} at ${p.merchant}`;
    await taskStub(c.env, auth.userId).fetch('https://task-coordinator/pause', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        userId: auth.userId,
        taskId,
        kind: 'input',
        message: pauseMessage,
        inputRequestId: req.id,
        ...(typeof body.checkpoint === 'string' ? { checkpoint: body.checkpoint } : {}),
        notify: true,
      }),
    });
  }

  return c.json({ ok: true, request: req }, 201);
});

app.post('/v1/task-runtime/:taskId/payment/wait-bank', async (c) => {
  const taskId = c.req.param('taskId');
  const auth = await authenticateTaskRuntimeRequest(c.env, c.req.header('authorization'), taskId);
  if (!auth) return c.json({ error: 'unauthorized' }, 401);

  const body = await readBody<{
    requestId?: string;
    bankName?: string;
    message?: string;
    timeoutSeconds?: number;
  }>(c);

  const { request, holdAliveUntil } = await markPaymentAwaitingBank(c.env, auth.userId, taskId, {
    ...(typeof body.requestId === 'string' ? { requestId: body.requestId } : {}),
    ...(typeof body.bankName === 'string' ? { bankName: body.bankName } : {}),
    ...(typeof body.message === 'string' ? { message: body.message } : {}),
    ...(typeof body.timeoutSeconds === 'number' ? { timeoutSeconds: body.timeoutSeconds } : {}),
  });

  await c.env.DB.prepare('update tasks set updated_at = ? where id = ? and user_id = ?')
    .bind(Date.now(), taskId, auth.userId)
    .run()
    .catch(() => {});

  await broadcastInputRequestUpdated(c.env, auth.userId, request);

  const bank = body.bankName?.trim() || request.payment?.bankName || 'your bank';
  const amount = request.payment?.amount || '';
  const chatMsg =
    (typeof body.message === 'string' && body.message.trim()) ||
    `${bank.toLowerCase()} needs you to approve the ${amount} charge in your app. tap approve there and i'll finish it.`;

  await postEeveeChatMessage(c.env, auth.userId, chatMsg, {
    urgency: 'urgent',
  });

  return c.json({ ok: true, request, holdAliveUntil });
});

app.post('/v1/task-runtime/:taskId/payment/confirm', async (c) => {
  const taskId = c.req.param('taskId');
  const auth = await authenticateTaskRuntimeRequest(c.env, c.req.header('authorization'), taskId);
  if (!auth) return c.json({ error: 'unauthorized' }, 401);

  const body = await readBody<{
    requestId?: string;
    receipt?: string;
    amount?: string;
  }>(c);

  const result = await confirmTaskPayment(c.env, auth.userId, taskId, {
    ...(typeof body.requestId === 'string' ? { requestId: body.requestId } : {}),
    ...(typeof body.receipt === 'string' ? { receipt: body.receipt } : {}),
    ...(typeof body.amount === 'string' ? { amount: body.amount } : {}),
  });
  await broadcastInputRequestUpdated(c.env, auth.userId, result.request);
  return c.json({ ok: true, ...result });
});

app.post('/v1/task-runtime/:taskId/payment/fail', async (c) => {
  const taskId = c.req.param('taskId');
  const auth = await authenticateTaskRuntimeRequest(c.env, c.req.header('authorization'), taskId);
  if (!auth) return c.json({ error: 'unauthorized' }, 401);

  const body = await readBody<{
    requestId?: string;
    reason?: string;
  }>(c);

  const result = await failTaskPayment(c.env, auth.userId, taskId, {
    ...(typeof body.requestId === 'string' ? { requestId: body.requestId } : {}),
    ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
  });
  await broadcastInputRequestUpdated(c.env, auth.userId, result.request);
  return c.json({ ok: true, ...result });
});

app.post('/v1/task-runtime/:taskId/payment/audit', async (c) => {
  const taskId = c.req.param('taskId');
  const auth = await authenticateTaskRuntimeRequest(c.env, c.req.header('authorization'), taskId);
  if (!auth) return c.json({ error: 'unauthorized' }, 401);

  const body = await readBody<{
    event?: string;
    toolName?: string;
    refNames?: unknown;
    targetHost?: string | null;
    detail?: string | null;
  }>(c);

  const event: PaymentAuditEventType =
    body.event === 'substitution_denied' ? 'substitution_denied' : 'substitution';
  const grant = await getTaskPaymentGrantState(c.env, auth.userId, taskId).catch(() => null);
  const refNames = Array.isArray(body.refNames)
    ? body.refNames.filter((x): x is string => typeof x === 'string')
    : [];

  await recordPaymentAuditEvent(c.env, {
    userId: auth.userId,
    taskId,
    requestId: grant?.requestId ?? null,
    grantId: grant?.grantId ?? null,
    event,
    toolName: typeof body.toolName === 'string' ? body.toolName : null,
    refNames,
    targetHost: typeof body.targetHost === 'string' ? body.targetHost : null,
    detail: typeof body.detail === 'string' ? body.detail : null,
  });

  return c.json({ ok: true });
});

app.get('/v1/task-runtime/:taskId/inputs/values', async (c) => {
  const taskId = c.req.param('taskId');
  const auth = await authenticateTaskRuntimeRequest(c.env, c.req.header('authorization'), taskId);
  if (!auth) return c.json({ error: 'unauthorized' }, 401);

  const targetHost = c.req.query('host')?.trim() || null;

  const [{ values: vaultValues, lockedCardRefs }, inputValues, paymentGrant] = await Promise.all([
    openNonCardVaultSecretsForTask(c.env, auth.userId).catch(() => ({
      values: new Map<string, string>(),
      lockedCardRefs: [] as string[],
    })),
    openSecureInputsForTask(c.env, auth.userId, taskId, { targetHost }),
    getTaskPaymentGrantState(c.env, auth.userId, taskId).catch(() => null),
  ]);

  // Task/chat sealed inputs (including any explicitly approved payment card values) override non-card vault entries.
  const merged = new Map<string, string>(vaultValues);
  for (const [k, v] of inputValues.entries()) {
    merged.set(k, v);
  }
  const stillLockedCards = lockedCardRefs.filter((ref) => !merged.has(ref));
  return c.json({
    values: Object.fromEntries(merged.entries()),
    lockedCardRefs: stillLockedCards,
    ...(paymentGrant ? { paymentGrant } : {}),
  });
});

app.post('/v1/task-runtime/:taskId/llm/openai/*', async (c) => {
  const taskId = c.req.param('taskId');
  const auth = await authenticateTaskRuntimeRequest(c.env, c.req.header('authorization'), taskId);
  if (!auth) return c.json({ error: { type: 'authentication_error', message: 'Unauthorized task token.' } }, 401);
  const marker = '/llm/openai/';
  const idx = c.req.path.indexOf(marker);
  const subpath = idx >= 0 ? c.req.path.slice(idx + marker.length) : '';
  return handleTaskOpenAiProxy(c.env, auth, subpath, c.req.raw, {
    scheduleBackground: (p) => scheduleWaitUntil(c, p),
  });
});

app.post('/v1/task-runtime/:taskId/llm/anthropic/*', async (c) => {
  const taskId = c.req.param('taskId');
  const auth = await authenticateTaskRuntimeRequest(c.env, c.req.header('authorization'), taskId);
  if (!auth) return c.json({ error: { type: 'authentication_error', message: 'Unauthorized task token.' } }, 401);
  const marker = '/llm/anthropic/';
  const idx = c.req.path.indexOf(marker);
  const subpath = idx >= 0 ? c.req.path.slice(idx + marker.length) : '';
  return handleTaskAnthropicProxy(c.env, auth, subpath, c.req.raw, {
    scheduleBackground: (p) => scheduleWaitUntil(c, p),
  });
});

app.post('/v1/task-runtime/:taskId/llm/decisions', async (c) => {
  const taskId = c.req.param('taskId');
  const auth = await authenticateTaskRuntimeRequest(c.env, c.req.header('authorization'), taskId);
  if (!auth) return c.json({ error: { code: 401, message: 'Unauthorized task token.' } }, 401);
  return handleTaskDecisionProxy(c.env, auth, c.req.raw, {
    scheduleBackground: (p) => scheduleWaitUntil(c, p),
  });
});

app.post('/v1/task-runtime/:taskId/llm/google/*', async (c) => {
  const taskId = c.req.param('taskId');
  const auth = await authenticateTaskRuntimeRequest(c.env, c.req.header('authorization'), taskId);
  if (!auth) return c.json({ error: { code: 401, message: 'Unauthorized task token.' } }, 401);
  const marker = '/llm/google/';
  const idx = c.req.path.indexOf(marker);
  const subpath = idx >= 0 ? c.req.path.slice(idx + marker.length) : '';
  return handleTaskGoogleProxy(c.env, auth, subpath, c.req.raw, {
    scheduleBackground: (p) => scheduleWaitUntil(c, p),
  });
});

app.put('/v1/task-runtime/:taskId/state', async (c) => {
  const taskId = c.req.param('taskId');
  const auth = await authenticateTaskRuntimeRequest(c.env, c.req.header('authorization'), taskId);
  if (!auth) return c.json({ error: 'unauthorized' }, 401);
  return handleTaskStatePut(c.env, auth, c.req.raw);
});

app.get('/v1/task-runtime/:taskId/state', async (c) => {
  const taskId = c.req.param('taskId');
  const auth = await authenticateTaskRuntimeRequest(c.env, c.req.header('authorization'), taskId);
  if (!auth) return c.json({ error: 'unauthorized' }, 401);
  return handleTaskStateGet(c.env, auth);
});

// --- Connected Computers (local Mac/Linux sidecar workers) ---

async function loadAccountSettings(env: Env, userId: string): Promise<AccountSettings> {
  const row = await env.DB.prepare('select settings_json as settingsJson from user_settings where user_id = ?')
    .bind(userId)
    .first<{ settingsJson: string }>();
  return enforceHostedSettings(env, normalizeAccountSettings(parseSettingsJson(row?.settingsJson)));
}

let voiceProfilesTableEnsured = false;

async function ensureVoiceProfilesTable(db: D1Database): Promise<void> {
  if (voiceProfilesTableEnsured) return;
  await db
    .prepare(
      'create table if not exists voice_profiles (' +
        'user_id text primary key references "user" ("id") on delete cascade, ' +
        'label text not null, ' +
        'model_id text not null, ' +
        'dim integer not null, ' +
        'embeddings_json text not null, ' +
        "known_speakers_json text not null default '[]', " +
        'require_voice_auth integer not null default 1, ' +
        'updated_at integer not null)',
    )
    .run();
  voiceProfilesTableEnsured = true;
}

async function loadVoiceProfile(env: Env, userId: string): Promise<VoiceProfile | null> {
  try {
    const row = await env.DB.prepare(
      'select label, model_id as modelId, dim, embeddings_json as embeddingsJson, known_speakers_json as knownSpeakersJson, require_voice_auth as requireVoiceAuth, updated_at as updatedAt ' +
        'from voice_profiles where user_id = ?',
    )
      .bind(userId)
      .first<{
        label: string;
        modelId: string;
        dim: number;
        embeddingsJson: string;
        knownSpeakersJson?: string;
        requireVoiceAuth: number;
        updatedAt: number;
      }>();
    if (!row) return null;
    const parsedEmbeddings = JSON.parse(row.embeddingsJson) as unknown;
    const valid = validateVoiceEmbeddings(parsedEmbeddings, row.dim);
    if (!valid.ok) return null;
    let parsedKnown: unknown = [];
    if (typeof row.knownSpeakersJson === 'string' && row.knownSpeakersJson.trim()) {
      try {
        parsedKnown = JSON.parse(row.knownSpeakersJson);
      } catch {
        parsedKnown = [];
      }
    }
    return {
      label: row.label?.trim() || 'Owner',
      modelId: row.modelId?.trim() || SPEAKER_EMBEDDING_MODEL_ID,
      dim: valid.dim,
      embeddings: valid.embeddings,
      knownSpeakers: normalizeKnownSpeakers(parsedKnown, valid.dim),
      requireVoiceAuth: row.requireVoiceAuth !== 0,
      updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

app.get('/v1/voice-profile', async (c) => {
  const user = c.get('user');
  const profile = await loadVoiceProfile(c.env, user.id);
  return c.json({
    profile,
    summary: summarizeVoiceProfile(profile),
  });
});

app.put('/v1/voice-profile', async (c) => {
  const user = c.get('user');
  const body = await readBody<{
    label?: string;
    modelId?: string;
    dim?: number;
    embeddings?: unknown;
    knownSpeakers?: unknown;
    requireVoiceAuth?: boolean;
  }>(c);

  const valid = validateVoiceEmbeddings(body.embeddings, typeof body.dim === 'number' ? body.dim : undefined);
  if (!valid.ok) {
    return c.json({ error: 'invalid_voice_profile', message: valid.error }, 400);
  }

  const existing = await loadVoiceProfile(c.env, user.id);
  const label =
    typeof body.label === 'string' && body.label.trim()
      ? body.label.trim().slice(0, 64)
      : user.name?.trim().split(/\s+/)[0] || 'Owner';
  const modelId =
    typeof body.modelId === 'string' && body.modelId.trim()
      ? body.modelId.trim().slice(0, 120)
      : SPEAKER_EMBEDDING_MODEL_ID;
  const knownSpeakers =
    body.knownSpeakers !== undefined
      ? normalizeKnownSpeakers(body.knownSpeakers, valid.dim)
      : existing?.knownSpeakers ?? [];
  const requireVoiceAuth = body.requireVoiceAuth !== false;
  const now = Date.now();

  await ensureVoiceProfilesTable(c.env.DB);
  await c.env.DB.prepare(
    'insert into voice_profiles (user_id, label, model_id, dim, embeddings_json, known_speakers_json, require_voice_auth, updated_at) ' +
      'values (?, ?, ?, ?, ?, ?, ?, ?) ' +
      'on conflict (user_id) do update set label = excluded.label, model_id = excluded.model_id, ' +
      'dim = excluded.dim, embeddings_json = excluded.embeddings_json, known_speakers_json = excluded.known_speakers_json, ' +
      'require_voice_auth = excluded.require_voice_auth, updated_at = excluded.updated_at',
  )
    .bind(
      user.id,
      label,
      modelId,
      valid.dim,
      JSON.stringify(valid.embeddings),
      JSON.stringify(knownSpeakers),
      requireVoiceAuth ? 1 : 0,
      now,
    )
    .run();

  const profile: VoiceProfile = {
    label,
    modelId,
    dim: valid.dim,
    embeddings: valid.embeddings,
    knownSpeakers,
    requireVoiceAuth,
    updatedAt: now,
  };

  return c.json({
    profile,
    summary: summarizeVoiceProfile(profile),
  });
});

app.patch('/v1/voice-profile/settings', async (c) => {
  const user = c.get('user');
  const body = await readBody<{ requireVoiceAuth?: boolean }>(c);
  if (typeof body.requireVoiceAuth !== 'boolean') {
    return c.json({ error: 'invalid_request', message: 'requireVoiceAuth boolean is required.' }, 400);
  }
  const existing = await loadVoiceProfile(c.env, user.id);
  if (!existing) {
    return c.json({ error: 'not_found', message: 'No voice profile enrolled.' }, 404);
  }
  const now = Date.now();
  await c.env.DB.prepare('update voice_profiles set require_voice_auth = ?, updated_at = ? where user_id = ?')
    .bind(body.requireVoiceAuth ? 1 : 0, now, user.id)
    .run();
  const updated: VoiceProfile = {
    ...existing,
    requireVoiceAuth: body.requireVoiceAuth,
    updatedAt: now,
  };
  return c.json({
    profile: updated,
    summary: summarizeVoiceProfile(updated),
  });
});

app.delete('/v1/voice-profile/speakers/:speakerId', async (c) => {
  const user = c.get('user');
  const speakerId = c.req.param('speakerId').trim();
  const existing = await loadVoiceProfile(c.env, user.id);
  if (!existing) {
    return c.json({ error: 'not_found', message: 'No voice profile enrolled.' }, 404);
  }
  const nextKnown = (existing.knownSpeakers ?? []).filter((s) => s.id !== speakerId);
  const now = Date.now();
  await c.env.DB.prepare('update voice_profiles set known_speakers_json = ?, updated_at = ? where user_id = ?')
    .bind(JSON.stringify(nextKnown), now, user.id)
    .run();
  const updated: VoiceProfile = {
    ...existing,
    knownSpeakers: nextKnown,
    updatedAt: now,
  };
  return c.json({
    profile: updated,
    summary: summarizeVoiceProfile(updated),
  });
});

app.delete('/v1/voice-profile', async (c) => {
  const user = c.get('user');
  await c.env.DB.prepare('delete from voice_profiles where user_id = ?').bind(user.id).run();
  return c.json({ ok: true });
});

app.get('/v1/settings', async (c) => {
  const user = c.get('user');
  return c.json({ settings: await loadAccountSettings(c.env, user.id) });
});

app.get('/v1/settings/overview', async (c) => {
  const user = c.get('user');
  const [
    settings,
    onePassword,
    secretNames,
    devicesPayload,
    voiceProfile,
    billing,
    emailHandle,
  ] = await Promise.all([
    loadAccountSettings(c.env, user.id).catch(() => normalizeAccountSettings(undefined)),
    getOnePasswordStatus(c.env, user.id).catch(() => ({
      connected: false,
      oauthConfigured: onePasswordOAuthConfigured(c.env),
      mode: null,
    })),
    listSecretNames(c.env, user.id).catch(() => [] as Array<{ name: string; updatedAt: number }>),
    loadUserComputers(c.env, user.id).catch(() => ({ computers: [], autoWakeConfigured: false })),
    loadVoiceProfile(c.env, user.id).catch(() => null),
    getBillingSummary(c.env.DB, user.id).catch(() => null),
    ensureUserEmailHandle(c.env.DB, user).catch(() => null),
  ]);

  return c.json({
    settings,
    onePassword,
    secrets: secretNames,
    computers: devicesPayload.computers,
    autoWakeConfigured: devicesPayload.autoWakeConfigured,
    voiceProfile: summarizeVoiceProfile(voiceProfile),
    billing,
    ...(emailHandle ? { emailHandle } : {}),
    hostedProviders: {
      gemini: Boolean(c.env.GEMINI_API_KEY?.trim()),
      openai: Boolean(c.env.OPENAI_API_KEY?.trim()),
    },
    hostedModels: {
      chat: hostedChatModel(c.env),
      voice: hostedVoiceModel(c.env),
    },
  });
});

function scheduleWaitUntil(
  c: { executionCtx: { waitUntil(promise: Promise<unknown>): void } },
  promise: Promise<unknown>,
): void {
  try {
    c.executionCtx.waitUntil(promise.catch(() => {}));
  } catch {
    void promise.catch(() => {});
  }
}

/**
 * Captures the user's approximate Cloudflare location and pre-warms the 15-minute
 * edge weather cache in the background so voice & chat always respond instantly.
 */
function warmAmbientFromRequest(
  c: { env: Env; req: { raw: Request }; executionCtx: { waitUntil(promise: Promise<unknown>): void } },
  userId: string,
): void {
  const loc = extractLocationFromRequest(c.req.raw);
  if (!loc) return;
  scheduleWaitUntil(
    c,
    Promise.all([
      saveUserLocation(c.env.DB, userId, loc).catch(() => {}),
      fetchFastWeather(loc).catch(() => null),
    ]),
  );
}

app.patch('/v1/settings', async (c) => {
  const user = c.get('user');
  const rawBody = await readBody<Partial<AccountSettings>>(c);
  // Chat and voice models are controlled by Eevee; users cannot override them.
  const { model: _ignoredModel, chatEngine: _ignoredChatEngine, chatgptModel: _ignoredChatGptModel, ...body } = rawBody;
  const existingRow = await c.env.DB.prepare('select settings_json as settingsJson from user_settings where user_id = ?')
    .bind(user.id)
    .first<{ settingsJson: string }>();
  const existingParsed = parseSettingsJson(existingRow?.settingsJson);
  const current = enforceHostedSettings(c.env, normalizeAccountSettings(existingParsed));
  const next = enforceHostedSettings(c.env, normalizeAccountSettings(body, current));
  const mergedJson = JSON.stringify({
    ...(existingParsed.lastLocation ? { lastLocation: existingParsed.lastLocation } : {}),
    ...next,
  });
  const now = Date.now();
  await c.env.DB.prepare(
    'insert into user_settings (user_id, settings_json, updated_at) values (?, ?, ?) ' +
      'on conflict (user_id) do update set settings_json = excluded.settings_json, updated_at = excluded.updated_at',
  )
    .bind(user.id, mergedJson, now)
    .run();
  if (c.env.TEXT_SESSIONS) {
    scheduleWaitUntil(
      c,
      textSessionStub(c.env, user.id)
        .fetch('https://text-session/proactive/schedule', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ userId: user.id }),
        })
        .catch(() => undefined),
    );
  }
  return c.json({ settings: next });
});

async function loadLgTvKeys(env: Env, userId: string): Promise<Record<string, string>> {
  try {
    const raw = await getSecret(env, userId, 'LGTV_CLIENT_KEYS');
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) {
        out[k] = v.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

async function saveLgTvKey(
  env: Env,
  userId: string,
  entry: { id?: string; ip?: string; clientKey: string },
): Promise<boolean> {
  const key = entry.clientKey.trim().slice(0, 256);
  if (!key) return false;
  try {
    const existing = await loadLgTvKeys(env, userId);
    const next: Record<string, string> = { ...existing };
    if (entry.ip && isPrivateLanIpv4(entry.ip)) {
      next[entry.ip.trim()] = key;
    }
    if (entry.id?.trim()) {
      next[entry.id.trim()] = key;
    }
    await setSecret(env, userId, 'LGTV_CLIENT_KEYS', JSON.stringify(next));
    return true;
  } catch {
    return false;
  }
}

async function loadSyncedTvsForDesktop(env: Env, userId: string): Promise<SyncedTvConfig[]> {
  const [rows, keys] = await Promise.all([
    env.DB.prepare(
      'select id, name, platform, settings_json as settingsJson from computers where user_id = ? order by last_seen_at desc limit 20',
    )
      .bind(userId)
      .all<{ id: string; name: string; platform: string; settingsJson: string | null }>()
      .then((r) => r.results ?? [])
      .catch(() => []),
    loadLgTvKeys(env, userId),
  ]);

  const out: SyncedTvConfig[] = [];
  for (const row of rows) {
    if (inferDeviceKind(row.platform) !== 'tv') continue;
    const settings = normalizeDeviceSettings(parseSettingsJson(row.settingsJson));
    const ip = settings.tvIp?.trim() ?? '';
    if (!ip || !isPrivateLanIpv4(ip)) continue;
    const clientKey = keys[row.id] || keys[ip] || undefined;
    out.push({
      id: row.id,
      name: row.name,
      ip,
      ...(settings.tvMac ? { mac: settings.tvMac } : {}),
      ...(settings.tvUdn ? { udn: settings.tvUdn } : {}),
      paired: Boolean(settings.tvPaired || clientKey),
      ...(clientKey ? { clientKey } : {}),
    });
  }
  return out;
}

async function loadUserComputers(env: Env, userId: string) {
  const [compRes, autoWakeConfigured, tvKeys] = await Promise.all([
    env.DB.prepare(
      'select id, name, platform, capabilities, settings_json as settingsJson, last_seen_at as lastSeenAt, created_at as createdAt from computers where user_id = ? order by last_seen_at desc',
    )
      .bind(userId)
      .all<{
        id: string;
        name: string;
        platform: string;
        capabilities: string;
        settingsJson: string | null;
        lastSeenAt: number;
        createdAt: number;
      }>(),
    isFlyAutoWakeConfigured(env, userId).catch(() => false),
    loadLgTvKeys(env, userId),
  ]);

  const devices = sortDevicesCloudFirst(
    compRes.results.map((r) => {
      const kind = inferDeviceKind(r.platform);
      const settings = normalizeDeviceSettings(parseSettingsJson(r.settingsJson));
      if (kind === 'tv') {
        const hasKey = Boolean(tvKeys[r.id] || (settings.tvIp && tvKeys[settings.tvIp]));
        if (hasKey && !settings.tvPaired) {
          settings.tvPaired = true;
        }
      }
      return {
        id: r.id,
        name: r.name,
        platform: r.platform,
        capabilities: parseCapabilitiesList(r.capabilities),
        lastSeenAt: r.lastSeenAt,
        createdAt: r.createdAt,
        kind,
        settings,
      };
    }),
  );

  return { computers: devices, autoWakeConfigured };
}

app.get('/v1/computers', async (c) => {
  const user = c.get('user');
  return c.json(await loadUserComputers(c.env, user.id));
});

app.post('/v1/tvs/pair-key', async (c) => {
  const user = c.get('user');
  const body = await readBody<{
    tvId?: string;
    ip?: string;
    name?: string;
    mac?: string;
    clientKey?: string;
  }>(c);
  const ip = typeof body.ip === 'string' ? body.ip.trim() : '';
  const clientKey = typeof body.clientKey === 'string' ? body.clientKey.trim() : '';
  if (!ip || !isPrivateLanIpv4(ip)) {
    return c.json({ error: 'invalid_ip', message: 'Valid private LAN TV IP is required.' }, 400);
  }
  if (!clientKey) {
    return c.json({ error: 'invalid_key', message: 'TV clientKey is required.' }, 400);
  }

  const normalizedMac = typeof body.mac === 'string' ? normalizeMacAddress(body.mac) : undefined;
  const rows = await c.env.DB.prepare(
    'select id, name, platform, settings_json as settingsJson from computers where user_id = ?',
  )
    .bind(user.id)
    .all<{ id: string; name: string; platform: string; settingsJson: string | null }>()
    .then((r) => r.results ?? []);

  const matchedIds: string[] = [];
  for (const row of rows) {
    if (inferDeviceKind(row.platform) !== 'tv') continue;
    const settings = normalizeDeviceSettings(parseSettingsJson(row.settingsJson));
    const matches = (body.tvId && row.id === body.tvId.trim()) || settings.tvIp === ip;
    if (!matches) continue;
    matchedIds.push(row.id);
    const nextSettings = normalizeDeviceSettings(
      {
        tvPaired: true,
        ...(normalizedMac && !settings.tvMac ? { tvMac: normalizedMac } : {}),
      },
      settings,
    );
    await c.env.DB.prepare('update computers set settings_json = ?, last_seen_at = ? where id = ? and user_id = ?')
      .bind(JSON.stringify(nextSettings), Date.now(), row.id, user.id)
      .run();
  }

  const saved = await saveLgTvKey(c.env, user.id, {
    ...(matchedIds[0] ? { id: matchedIds[0] } : body.tvId ? { id: body.tvId.trim() } : {}),
    ip,
    clientKey,
  });

  return c.json({ ok: true, saved, matchedIds });
});

app.post('/v1/computers/token', async (c) => {
  const user = c.get('user');
  const body = await readBody<{ label?: string }>(c);
  const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim() : 'Eevee VPS Worker';
  const minted = await createWorkerSessionToken(c.env, user.id, label);
  const serverUrl = new URL(c.env.BETTER_AUTH_URL || c.req.url).origin;
  return c.json({
    sessionId: minted.sessionId,
    token: minted.token,
    expiresAt: minted.expiresAt,
    serverUrl,
  });
});

app.post('/v1/computers/register', async (c) => {
  const user = c.get('user');
  const body = await readBody<{
    id?: string;
    name?: string;
    platform?: string;
    capabilities?: string[];
    settings?: Partial<DeviceSettings>;
    tvClientKey?: string;
  }>(c);
  const id = body.id?.trim() || crypto.randomUUID();
  const name = body.name?.trim() || 'My Computer';
  const platform = body.platform?.trim() || 'darwin';
  const kind = inferDeviceKind(platform);
  const defaultCaps =
    kind === 'tv'
      ? ['tv', 'apps', 'wol', 'media']
      : kind === 'mobile'
        ? ['voice', 'mobile']
        : ['voice'];
  const parsedCapabilities = Array.isArray(body.capabilities) ? body.capabilities : defaultCaps;
  const capabilities = JSON.stringify(parsedCapabilities);
  const isCloudWorker = isCloudWorkerDevice({ capabilities: parsedCapabilities, platform });
  const now = Date.now();
  const tvClientKey = kind === 'tv' && typeof body.tvClientKey === 'string' ? body.tvClientKey.trim() : '';

  const existing = await c.env.DB.prepare(
    'select name, settings_json as settingsJson from computers where id = ? and user_id = ?',
  )
    .bind(id, user.id)
    .first<{ name: string; settingsJson: string | null }>();

  const effectiveName = existing?.name?.trim() ? existing.name : name;
  const existingSettings = existing
    ? normalizeDeviceSettings(parseSettingsJson(existing.settingsJson))
    : undefined;
  const registerPatch: Partial<DeviceSettings> = {
    ...(body.settings?.availableOutputs
      ? { availableOutputs: body.settings.availableOutputs }
      : {}),
    ...(body.settings?.discoveredTvs
      ? { discoveredTvs: body.settings.discoveredTvs }
      : {}),
    ...(body.settings?.localBridgePort !== undefined
      ? { localBridgePort: body.settings.localBridgePort }
      : {}),
    ...(kind === 'tv' && body.settings?.tvIp !== undefined ? { tvIp: body.settings.tvIp } : {}),
    ...(kind === 'tv' && body.settings?.tvMac !== undefined ? { tvMac: body.settings.tvMac } : {}),
    ...(kind === 'tv' && body.settings?.tvUdn !== undefined ? { tvUdn: body.settings.tvUdn } : {}),
    ...(kind === 'tv' && (body.settings?.tvPaired !== undefined || tvClientKey)
      ? { tvPaired: Boolean(body.settings?.tvPaired || tvClientKey) }
      : {}),
  };
  const effectiveSettings = existingSettings
    ? normalizeDeviceSettings(registerPatch, existingSettings)
    : normalizeDeviceSettings({
        ...body.settings,
        ...(kind === 'tv' && tvClientKey ? { tvPaired: true } : {}),
      });

  await c.env.DB.prepare(
    'insert into computers (id, user_id, name, platform, capabilities, settings_json, last_seen_at, created_at) values (?, ?, ?, ?, ?, ?, ?, ?) ' +
      'on conflict (id) do update set platform = excluded.platform, capabilities = excluded.capabilities, settings_json = excluded.settings_json, last_seen_at = excluded.last_seen_at where computers.user_id = excluded.user_id',
  )
    .bind(id, user.id, effectiveName, platform, capabilities, JSON.stringify(effectiveSettings), now, now)
    .run();

  // Replace stale offline cloud-worker rows when a new machine ID registers (e.g. after volume
  // replacement or migration), while leaving concurrently online duplicates visible.
  if (isCloudWorker) {
    const staleBefore = now - CLOUD_WORKER_ONLINE_WINDOW_MS;
    await c.env.DB.prepare(
      'delete from computers where user_id = ? and id != ? and last_seen_at < ? and (lower(platform) = ? or capabilities like ?)',
    )
      .bind(user.id, id, staleBefore, 'linux-vps', `%"${CLOUD_WORKER_CAPABILITY}"%`)
      .run()
      .catch(() => {});
  }

  if (kind === 'tv' && tvClientKey) {
    await saveLgTvKey(c.env, user.id, {
      id,
      ...(effectiveSettings.tvIp ? { ip: effectiveSettings.tvIp } : {}),
      clientKey: tvClientKey,
    });
  }

  const [account, tvs] = await Promise.all([
    loadAccountSettings(c.env, user.id),
    kind === 'computer' ? loadSyncedTvsForDesktop(c.env, user.id) : Promise.resolve(undefined),
  ]);
  warmAmbientFromRequest(c, user.id);
  return c.json({
    computer: { id, name: effectiveName, platform, lastSeenAt: now, kind, settings: effectiveSettings },
    account,
    ...(tvs ? { tvs } : {}),
  });
});

app.get('/v1/computers/:id/config', async (c) => {
  const user = c.get('user');
  const computerId = c.req.param('id');
  warmAmbientFromRequest(c, user.id);
  const row = await c.env.DB.prepare(
    'select id, name, platform, settings_json as settingsJson, last_seen_at as lastSeenAt, created_at as createdAt from computers where id = ? and user_id = ?',
  )
    .bind(computerId, user.id)
    .first<{
      id: string;
      name: string;
      platform: string;
      settingsJson: string | null;
      lastSeenAt: number;
      createdAt: number;
    }>();
  if (!row) return c.json({ error: 'not_found', message: 'Device not registered' }, 404);

  const now = Date.now();
  await c.env.DB.prepare('update computers set last_seen_at = ? where id = ? and user_id = ?')
    .bind(now, computerId, user.id)
    .run();

  const [account, tvs] = await Promise.all([
    loadAccountSettings(c.env, user.id),
    loadSyncedTvsForDesktop(c.env, user.id),
  ]);
  return c.json({
    computer: {
      id: row.id,
      name: row.name,
      platform: row.platform,
      lastSeenAt: now,
      createdAt: row.createdAt,
      kind: inferDeviceKind(row.platform),
      settings: normalizeDeviceSettings(parseSettingsJson(row.settingsJson)),
    },
    account,
    tvs,
  });
});

app.patch('/v1/computers/:id', async (c) => {
  const user = c.get('user');
  const computerId = c.req.param('id');
  const body = await readBody<{ name?: string; settings?: Partial<DeviceSettings>; tvClientKey?: string }>(c);
  const existing = await c.env.DB.prepare(
    'select id, name, platform, capabilities, settings_json as settingsJson, last_seen_at as lastSeenAt, created_at as createdAt from computers where id = ? and user_id = ?',
  )
    .bind(computerId, user.id)
    .first<{
      id: string;
      name: string;
      platform: string;
      capabilities: string | null;
      settingsJson: string | null;
      lastSeenAt: number;
      createdAt: number;
    }>();
  if (!existing) return c.json({ error: 'not_found', message: 'Device not found' }, 404);

  const kind = inferDeviceKind(existing.platform);
  const tvClientKey = kind === 'tv' && typeof body.tvClientKey === 'string' ? body.tvClientKey.trim() : '';
  const nextName = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 80) : existing.name;
  const currentSettings = normalizeDeviceSettings(parseSettingsJson(existing.settingsJson));
  const settingsPatch: Partial<DeviceSettings> | undefined =
    body.settings || tvClientKey
      ? {
          ...(body.settings ?? {}),
          ...(tvClientKey ? { tvPaired: true } : {}),
        }
      : undefined;
  const nextSettings = settingsPatch ? normalizeDeviceSettings(settingsPatch, currentSettings) : currentSettings;

  await c.env.DB.prepare('update computers set name = ?, settings_json = ? where id = ? and user_id = ?')
    .bind(nextName, JSON.stringify(nextSettings), computerId, user.id)
    .run();

  if (kind === 'tv' && tvClientKey) {
    await saveLgTvKey(c.env, user.id, {
      id: existing.id,
      ...(nextSettings.tvIp ? { ip: nextSettings.tvIp } : {}),
      clientKey: tvClientKey,
    });
  }

  return c.json({
    computer: {
      id: existing.id,
      name: nextName,
      platform: existing.platform,
      capabilities: parseCapabilitiesList(existing.capabilities),
      lastSeenAt: existing.lastSeenAt,
      createdAt: existing.createdAt,
      kind,
      settings: nextSettings,
    },
  });
});

app.delete('/v1/computers/:id', async (c) => {
  const user = c.get('user');
  const computerId = c.req.param('id');
  const res = await c.env.DB.prepare('delete from computers where id = ? and user_id = ?')
    .bind(computerId, user.id)
    .run();
  return c.json({ ok: true, deleted: (res.meta.changes ?? 0) > 0 });
});

app.post('/v1/computers/:id/sleep', async (c) => {
  const user = c.get('user');
  const computerId = c.req.param('id');
  const pending = await c.env.DB.prepare(
    "select id from tasks where user_id = ? and status in ('queued', 'running') and target in ('cloud', 'boat') limit 1",
  )
    .bind(user.id)
    .first<{ id: string }>()
    .catch(() => null);
  if (pending) {
    return c.json({ ok: true, suspended: false, reason: 'active_or_queued_task' });
  }
  await c.env.DB.prepare('update computers set last_seen_at = ? where id = ? and user_id = ?')
    .bind(Date.now(), computerId, user.id)
    .run()
    .catch(() => {});
  const res = await suspendIdleUserFlyMachine(c.env, user.id);
  return c.json({ ok: true, suspended: res.suspended, ...(res.error ? { error: res.error } : {}) });
});

app.delete('/v1/sessions/:id', async (c) => {
  const user = c.get('user');
  const sessionId = c.req.param('id');
  const res = await c.env.DB.prepare('delete from "session" where "id" = ? and "userId" = ?')
    .bind(sessionId, user.id)
    .run();
  return c.json({ ok: true, deleted: (res.meta.changes ?? 0) > 0 });
});

app.get('/v1/computers/:id/poll', async (c) => {
  const user = c.get('user');
  const computerId = c.req.param('id');
  const now = Date.now();
  await c.env.DB.prepare('update computers set last_seen_at = ? where id = ? and user_id = ?')
    .bind(now, computerId, user.id)
    .run();

  const compRow = await c.env.DB.prepare(
    'select name, platform, capabilities from computers where id = ? and user_id = ?',
  )
    .bind(computerId, user.id)
    .first<{ name: string | null; platform: string | null; capabilities: string | null }>()
    .catch(() => null);
  const capabilities = parseCapabilitiesList(compRow?.capabilities);
  const isCloudWorker = capabilities.includes(CLOUD_WORKER_CAPABILITY);

  // Cloud workers claim queued `cloud` tasks (and any `computer` tasks pinned directly to them).
  // Desktop computers claim queued `computer` tasks (matching computerId or unassigned).
  const candidate = isCloudWorker
    ? await c.env.DB.prepare(
        "select id, description, runner, model, session_id as sessionId, urgency, target from tasks where user_id = ? and status = 'queued' and ((target in ('cloud', 'boat') and (computer_id is null or computer_id = ?)) or (target = 'computer' and computer_id = ?)) order by created_at asc limit 1",
      )
        .bind(user.id, computerId, computerId)
        .first<{
          id: string;
          description: string;
          runner: string | null;
          model: string | null;
          sessionId: string;
          urgency: string;
          target: string;
        }>()
    : await c.env.DB.prepare(
        "select id, description, runner, model, session_id as sessionId, urgency, target from tasks where user_id = ? and target = 'computer' and status = 'queued' and (computer_id is null or computer_id = ?) order by created_at asc limit 1",
      )
        .bind(user.id, computerId)
        .first<{
          id: string;
          description: string;
          runner: string | null;
          model: string | null;
          sessionId: string;
          urgency: string;
          target: string;
        }>();

  if (!candidate) return c.json({ task: null });

  const claim = await c.env.DB.prepare(
    "update tasks set status = 'running', computer_id = ?, started_at = ?, updated_at = ? where id = ? and status = 'queued'",
  )
    .bind(computerId, now, now, candidate.id)
    .run();
  if ((claim.meta.changes ?? 0) !== 1) return c.json({ task: null });

  if (isCloudWorker) {
    const serverOrigin = new URL(c.env.BETTER_AUTH_URL || c.req.url).origin;
    const payload = await buildCloudWorkerTaskPayload(c.env, user.id, {
      id: candidate.id,
      description: candidate.description,
      runner: candidate.runner,
      model: candidate.model,
      sessionId: candidate.sessionId,
      serverOrigin,
    });
    if (payload.runner !== candidate.runner || payload.model !== candidate.model) {
      await c.env.DB.prepare('update tasks set runner = ?, model = ?, updated_at = ? where id = ?')
        .bind(payload.runner, payload.model, now, candidate.id)
        .run()
        .catch(() => {});
    }
    return c.json({
      task: {
        ...candidate,
        runner: payload.runner,
        model: payload.model,
      },
      prompt: payload.prompt,
      mcpConfig: payload.mcpConfig,
      mcpServerNames: payload.mcpServerNames,
      vaultItems: payload.vaultItems,
      env: payload.env,
      ...(payload.resumeSessionId ? { resumeSessionId: payload.resumeSessionId } : {}),
      ...(payload.taskRuntime ? { taskRuntime: payload.taskRuntime } : {}),
      ...(payload.eeveeConfig ? { eeveeConfig: payload.eeveeConfig } : {}),
      ...(payload.eeveeResume ? { eeveeResume: payload.eeveeResume } : {}),
      ...(payload.accountEmail ? { accountEmail: payload.accountEmail } : {}),
      ...(payload.inputNames ? { inputNames: payload.inputNames } : {}),
    });
  }

  const [taskMcp, runtimeState] = await Promise.all([
    buildTaskMcpConfig(c.env, user.id).catch(() => ({
      config: { mcpServers: {} },
      serverNames: [] as string[],
    })),
    getTaskRuntimeState(c.env, user.id, candidate.id).catch(() => null),
  ]);

  const resumeSessionId =
    runtimeState && runtimeState.resumeCount > 0 && runtimeState.runnerSessionId?.trim()
      ? runtimeState.runnerSessionId.trim()
      : undefined;

  const prompt = buildDesktopTaskPrompt({
    description: candidate.description,
    computerName: compRow?.name,
    platform: compRow?.platform,
    ...(runtimeState && runtimeState.resumeCount > 0
      ? {
          resume: {
            wasPaused: Boolean(runtimeState.pauseMessage),
            pauseMessage: runtimeState.pauseMessage,
            userMessage: runtimeState.lastResumeMessage,
          },
        }
      : {}),
  });

  return c.json({
    task: candidate,
    prompt,
    mcpConfig: taskMcp.config,
    ...(resumeSessionId ? { resumeSessionId } : {}),
  });
});

app.post('/v1/computers/:id/tasks/:taskId/progress', async (c) => {
  const user = c.get('user');
  const computerId = c.req.param('id');
  const taskId = c.req.param('taskId');
  const body = await readBody<ComputerTaskProgressBody>(c);
  const result = await handleComputerTaskProgress(c.env, user.id, computerId, taskId, body);
  if (result.notFound) {
    return c.json({ error: 'not_found', cancelled: true }, 404);
  }
  let vncViewerIds: string[] = [];
  if (!result.cancelled) {
    try {
      const pendingRes = await taskStub(c.env, user.id).fetch(
        `https://tasks.internal/vnc/pending?taskId=${encodeURIComponent(taskId)}`,
      );
      if (pendingRes.ok) {
        const pendingData = (await pendingRes.json()) as { viewerIds?: string[] };
        if (Array.isArray(pendingData.viewerIds)) vncViewerIds = pendingData.viewerIds;
      }
    } catch {}
  }
  return c.json({ ok: result.ok, cancelled: result.cancelled, vncViewerIds });
});

app.get('/v1/computers/:id/tasks/:taskId/vnc/pending', async (c) => {
  const user = c.get('user');
  const taskId = c.req.param('taskId');
  const row = await c.env.DB.prepare('select id from tasks where id = ? and user_id = ?')
    .bind(taskId, user.id)
    .first<{ id: string }>();
  if (!row) return c.json({ error: 'not_found' }, 404);
  const pendingRes = await taskStub(c.env, user.id).fetch(
    `https://tasks.internal/vnc/pending?taskId=${encodeURIComponent(taskId)}`,
  );
  if (!pendingRes.ok) return c.json({ viewerIds: [], activeViewerCount: 0 });
  return c.json(await pendingRes.json());
});

app.get('/v1/computers/:id/tasks/:taskId/vnc/ws', async (c) => {
  const user = c.get('user');
  const computerId = c.req.param('id');
  const taskId = c.req.param('taskId');
  const viewerId = c.req.query('viewerId') ?? '';
  if (!viewerId) return c.json({ error: 'missing_viewer_id' }, 400);
  const row = await c.env.DB.prepare('select id from tasks where id = ? and user_id = ?')
    .bind(taskId, user.id)
    .first<{ id: string }>();
  if (!row) return c.json({ error: 'not_found' }, 404);
  const doUrl = new URL('https://tasks.internal/vnc/worker');
  doUrl.searchParams.set('taskId', taskId);
  doUrl.searchParams.set('viewerId', viewerId);
  doUrl.searchParams.set('computerId', computerId);
  return taskStub(c.env, user.id).fetch(new Request(doUrl.toString(), c.req.raw));
});

/** The machine's side of a task's screen: it hears about viewers at once and answers requests for a frame. */
app.get('/v1/computers/:id/tasks/:taskId/screen/ws', async (c) => {
  const user = c.get('user');
  const taskId = c.req.param('taskId');
  const problem = await findLiveCloudTask(c.env, user.id, taskId);
  if (problem?.status === 404) return c.json({ error: problem.error }, problem.status);
  return taskStub(c.env, user.id).fetch(
    new Request(`https://tasks.internal/screen/machine?taskId=${encodeURIComponent(taskId)}`, c.req.raw),
  );
});

async function resolveDesktopComputerForTask(
  db: D1Database,
  userId: string,
): Promise<{ id: string; name: string; capabilities: string[]; lastSeenAt: number } | null> {
  const { results } = await db
    .prepare(
      "select id, name, platform, capabilities, last_seen_at as lastSeenAt from computers where user_id = ? and platform not like 'webos%' order by last_seen_at desc limit 10",
    )
    .bind(userId)
    .all<{ id: string; name: string; platform: string | null; capabilities: string; lastSeenAt: number }>();

  const rows = (results ?? [])
    .filter((r) => inferDeviceKind(r.platform) === 'computer')
    .map((r) => ({
      id: r.id,
      name: r.name,
      capabilities: parseCapabilitiesList(r.capabilities),
      lastSeenAt: r.lastSeenAt,
    }))
    .filter((r) => !r.capabilities.includes(CLOUD_WORKER_CAPABILITY));
  if (rows.length === 0) return null;

  const onlineThreshold = Date.now() - 5 * 60_000;
  const onlineCua = rows.find(
    (r) => r.lastSeenAt > onlineThreshold && (r.capabilities.includes('cua') || r.capabilities.includes('computer-tasks')),
  );
  if (onlineCua) return onlineCua;

  const anyCua = rows.find((r) => r.capabilities.includes('cua') || r.capabilities.includes('computer-tasks'));
  if (anyCua) return anyCua;

  return rows[0] ?? null;
}

const ALLOWED_AGENT_MODELS = new Set([
  'gemini-helium',
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'gemini-decision-2',
  'gemini-2.5-flash',
  'gemini-2.5-pro',
  'gemini-2.5-flash-lite',
]);

app.post('/v1/computers/:id/tasks/:taskId/complete', async (c) => {
  const user = c.get('user');
  const taskId = c.req.param('taskId');
  const body = await readBody<{
    status: 'completed' | 'failed';
    stdout: string;
    stderr: string;
    exitCode: number;
    error: string | null;
    paused?: boolean;
    pauseMessage?: string;
    sessionId?: string;
    finalFrame?: string;
  }>(c);
  const requestedStatus = body.status === 'failed' ? 'failed' : 'completed';
  const now = Date.now();
  // Defense-in-depth: scrub any sealed input / approved payment card values before persisting stdout/stderr.
  const activeSecretValues = await openSecureInputsForTask(c.env, user.id, taskId).catch(
    () => new Map<string, string>(),
  );
  const masks = activeSecretValues.size > 0 ? secretMasks(activeSecretValues) : [];
  const stdout = masks.length > 0 ? scrubSecrets(body.stdout ?? '', masks) : (body.stdout ?? '');
  const stderr = masks.length > 0 ? scrubSecrets(body.stderr ?? '', masks) : (body.stderr ?? '');
  const parsed = parseTaskStream(stdout);
  const effectiveSessionId =
    (typeof body.sessionId === 'string' && body.sessionId.trim()) || parsed.sessionId || null;
  // Saved before the status moves, so a client that sees the task stop finds the frame to freeze on.
  await saveFinalScreen(c.env, user.id, taskId, body.finalFrame).catch(() => {});
  const existing = await c.env.DB.prepare(
    'select status, target, started_at as startedAt, description from tasks where id = ? and user_id = ?',
  )
    .bind(taskId, user.id)
    .first<{ status: string; target: string | null; startedAt: number | null; description: string }>()
    .catch(() => null);
  const currentRuntime = await getTaskRuntimeState(c.env, user.id, taskId).catch(() => null);

  // The user can answer a card before the run that asked for it has finished exiting. The task is already
  // moving again by then, so this late report must not pause it a second time or finish it.
  const requeued = existing?.status === 'queued' && (currentRuntime?.resumeCount ?? 0) > 0;
  if (existing && existing.status !== 'cancelled' && currentRuntime?.state !== 'paused' && (requeued || parsed.pauseRequest)) {
    const askedId = parsed.pauseRequest?.inputRequestId;
    const asked = askedId ? await getInputRequest(c.env, user.id, askedId).catch(() => null) : null;
    if (requeued || asked?.status === 'provided' || asked?.status === 'dismissed') {
      if (parsed.artifacts.length > 0) {
        await upsertTaskArtifacts(c.env, user.id, taskId, parsed.artifacts).catch(() => {});
      }
      if (effectiveSessionId && !currentRuntime?.runnerSessionId) {
        await upsertTaskRuntimeState(c.env, user.id, taskId, { runnerSessionId: effectiveSessionId }).catch(() => {});
      }
      return c.json({ ok: true, taskId, status: existing.status });
    }
  }

  let coordinatorPaused = false;
  if (existing?.status !== 'cancelled' && currentRuntime?.state !== 'paused') {
    const coordRes = await taskStub(c.env, user.id)
      .fetch('https://task-coordinator/complete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          userId: user.id,
          taskId,
          status: requestedStatus,
          stdout,
          stderr,
          error: body.error ?? null,
          ...(body.paused === true ? { paused: true } : {}),
          ...(typeof body.pauseMessage === 'string' ? { pauseMessage: body.pauseMessage } : {}),
          ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
        }),
      })
      .catch(() => null);
    if (coordRes?.ok) {
      const coordBody = (await coordRes.json().catch(() => ({}))) as { paused?: boolean };
      coordinatorPaused = coordBody.paused === true;
    }
  }

  const isPaused =
    existing?.status !== 'cancelled' &&
    (currentRuntime?.state === 'paused' ||
      coordinatorPaused ||
      body.paused === true ||
      Boolean(parsed.pauseRequest));
  const status =
    existing?.status === 'cancelled'
      ? 'cancelled'
      : isPaused
        ? 'paused'
        : requestedStatus;
  const nextTitle = parsed.title ? deriveTaskTitle(parsed.title, parsed.title) : null;
  const durationMs =
    parsed.durationMs ?? (existing?.startedAt ? Math.max(0, now - existing.startedAt) : null);

  if (isPaused) {
    try {
      await c.env.DB.prepare(
        'update tasks set title = coalesce(?, title), stdout = ?, stderr = ?, result = ?, steps_json = ?, tools_used_json = ?, duration_ms = coalesce(?, duration_ms), usage_json = coalesce(?, usage_json), updated_at = ? where id = ? and user_id = ?',
      )
        .bind(
          nextTitle,
          stdout,
          stderr,
          parsed.result,
          JSON.stringify(parsed.steps),
          JSON.stringify(parsed.toolsUsed),
          durationMs,
          parsed.usage ? JSON.stringify(parsed.usage) : null,
          now,
          taskId,
          user.id,
        )
        .run();
    } catch {
      await c.env.DB.prepare(
        'update tasks set stdout = ?, stderr = ?, updated_at = ? where id = ? and user_id = ?',
      )
        .bind(stdout, stderr, now, taskId, user.id)
        .run();
    }
    if (parsed.artifacts.length > 0) {
      await upsertTaskArtifacts(c.env, user.id, taskId, parsed.artifacts).catch(() => {});
    }
    if (!coordinatorPaused && currentRuntime?.state !== 'paused' && (body.paused === true || parsed.pauseRequest)) {
      const pauseKind = parsed.pauseRequest?.kind ?? 'action';
      const pauseMessage =
        (typeof body.pauseMessage === 'string' && body.pauseMessage.trim()) ||
        parsed.pauseRequest?.message ||
        'Task paused and waiting for you to continue.';
      await upsertTaskRuntimeState(c.env, user.id, taskId, {
        state: 'paused',
        pauseKind,
        pauseMessage,
        pauseInputRequestId: parsed.pauseRequest?.inputRequestId ?? null,
        checkpoint: parsed.pauseRequest?.checkpoint
          ? { summary: parsed.pauseRequest.checkpoint, savedAt: now }
          : currentRuntime?.checkpoint ?? null,
        runnerSessionId: effectiveSessionId ?? currentRuntime?.runnerSessionId ?? null,
        pausedAt: now,
      }).catch(() => {});
      await trySetTaskPausedStatus(c.env, taskId, now);
      await broadcastTaskUpdated(c.env, user.id, {
        taskId,
        status: 'paused',
        pauseMessage,
        pauseKind,
        pauseInputRequestId: parsed.pauseRequest?.inputRequestId ?? null,
      });
    } else if (effectiveSessionId && effectiveSessionId !== currentRuntime?.runnerSessionId) {
      await upsertTaskRuntimeState(c.env, user.id, taskId, {
        runnerSessionId: effectiveSessionId,
      }).catch(() => {});
    }
    return c.json({ ok: true, taskId, status: 'paused' });
  }

  if (existing?.target !== 'computer' && (status === 'completed' || status === 'failed')) {
    const flyCredits = computeFlyTaskCredits(durationMs ?? 60_000);
    const runSeq = currentRuntime?.resumeCount ?? 0;
    const metered = await recordUsageEvent(c.env.DB, {
      userId: user.id,
      idempotencyKey: `fly_task:${taskId}:${runSeq}`,
      kind: 'fly_task',
      credits: flyCredits,
      rawQuantity: Math.max(0, durationMs ?? 60_000),
      meta: { taskId, runSeq, status, durationMs },
    }).catch(() => null);
    if (metered) {
      maybeScheduleBulkFlush(c.env, user.id, metered.pendingCount, (p) => scheduleWaitUntil(c, p));
    }
    scheduleWaitUntil(
      c,
      finalizeAndLogTaskEconomics({
        db: c.env.DB,
        userId: user.id,
        taskId,
        status,
        durationMs,
      }).catch(() => null),
    );
  }

  try {
    await c.env.DB.prepare(
      'update tasks set status = ?, title = coalesce(?, title), stdout = ?, stderr = ?, result = ?, steps_json = ?, tools_used_json = ?, duration_ms = coalesce(?, duration_ms), usage_json = coalesce(?, usage_json), exit_code = ?, error = ?, finished_at = ?, updated_at = ? where id = ? and user_id = ?',
    )
      .bind(
        status,
        nextTitle,
        stdout,
        stderr,
        parsed.result,
        JSON.stringify(parsed.steps),
        JSON.stringify(parsed.toolsUsed),
        durationMs,
        parsed.usage ? JSON.stringify(parsed.usage) : null,
        body.exitCode ?? (status === 'completed' ? 0 : 1),
        body.error ?? null,
        now,
        now,
        taskId,
        user.id,
      )
      .run();
  } catch {
    await c.env.DB.prepare(
      'update tasks set status = ?, stdout = ?, stderr = ?, exit_code = ?, error = ?, finished_at = ?, updated_at = ? where id = ? and user_id = ?',
    )
      .bind(
        status,
        stdout,
        stderr,
        body.exitCode ?? (status === 'completed' ? 0 : 1),
        body.error ?? null,
        now,
        now,
        taskId,
        user.id,
      )
      .run();
  }

  if (parsed.artifacts.length > 0) {
    await upsertTaskArtifacts(c.env, user.id, taskId, parsed.artifacts).catch(() => {});
  }

  await upsertTaskRuntimeState(c.env, user.id, taskId, {
    state: 'completed',
    pauseKind: null,
    pauseMessage: null,
    pauseInputRequestId: null,
    ...(effectiveSessionId ? { runnerSessionId: effectiveSessionId } : {}),
  }).catch(() => {});
  await deleteTaskInputValues(c.env, user.id, taskId).catch(() => {});
  await broadcastTaskUpdated(c.env, user.id, { taskId, status });

  let completionNotified = false;
  if (
    (status === 'completed' || status === 'failed') &&
    existing?.status !== 'completed' &&
    existing?.status !== 'failed' &&
    existing?.status !== 'cancelled'
  ) {
    try {
      const [saved, sent] =
        status === 'completed'
          ? await Promise.all([
              listTaskArtifacts(c.env, user.id, taskId).catch(() => []),
              listSentArtifactIds(c.env, user.id, taskId).catch(() => new Set<string>()),
            ])
          : [[], new Set<string>()];
      const unsent = saved.filter((a) => !sent.has(a.id));
      const images = unsent
        // The machine's last frame belongs to the task's screen. Eevee sends the pictures the work saved.
        .filter((a) => a.kind === 'image' && !a.screen)
        .map((a) => ({
          id: a.id,
          title: a.title,
          ...(a.mimeType ? { mimeType: a.mimeType } : {}),
          taskId,
          artifactId: a.id,
        }));
      // Files and PDFs first: when Eevee makes no choice, only the first few are sent.
      const isFile = (a: (typeof unsent)[number]) => a.kind === 'file' || a.mimeType === 'application/pdf';
      const files = [
        ...unsent.filter(isFile),
        ...unsent.filter((a) => a.kind !== 'image' && !isFile(a)),
      ].map(artifactChatFile);
      const notifyRes = await reportTaskCompletionToChat({
        env: c.env,
        userId: user.id,
        taskId,
        status,
        previousStatus: existing?.status ?? null,
        description: existing?.description ?? '',
        result: parsed.result,
        stdout,
        stderr,
        error: body.error ?? null,
        resumeCount: currentRuntime?.resumeCount ?? 0,
        ...(images.length > 0 ? { images } : {}),
        ...(files.length > 0 ? { files } : {}),
      });
      completionNotified = notifyRes.posted;
    } catch {
      // Non-fatal: task status is already persisted in D1.
    }
  }

  if (status === 'completed') {
    const taskOutcomeText = (parsed.result || stdout).trim();
    if (taskOutcomeText.length >= 20) {
      scheduleWaitUntil(
        c,
        (async () => {
          const taskRow = await c.env.DB.prepare('select description from tasks where id = ? and user_id = ?')
            .bind(taskId, user.id)
            .first<{ description: string }>()
            .catch(() => null);
          if (!taskRow?.description) return;
          const [chatgptAccessToken, geminiKey, openaiKey] = await Promise.all([
            userChatGptAccessToken(c.env, user.id).catch(() => undefined),
            resolveVoiceKey(c.env, user.id).catch(() => undefined),
            resolveOpenAiApiKey(c.env, user.id).catch(() => undefined),
          ]);
          const engine = new MemoryEngine(c.env.DB, user.id, {
            ...(geminiKey || openaiKey
              ? {
                  embeddings: {
                    ...(geminiKey ? { geminiApiKey: geminiKey } : {}),
                    ...(openaiKey ? { openaiApiKey: openaiKey } : {}),
                  },
                }
              : {}),
          });
          await engine.ingestTaskOutcome({
            taskId,
            description: taskRow.description,
            result: taskOutcomeText,
            toolsUsed: parsed.toolsUsed,
            ...(chatgptAccessToken ? { chatgptAccessToken } : {}),
            ...(geminiKey ? { apiKey: geminiKey } : {}),
            ...(openaiKey ? { openaiApiKey: openaiKey } : {}),
          });
        })().catch(() => {}),
      );
    }
  }

  return c.json({ ok: true, taskId, status, notified: completionNotified });
});

// --- ChatGPT Chat OAuth (deprecated: chat & tasks are hosted by Eevee) ---

app.get('/v1/chatgpt/status', async (c) => {
  return c.json({ connected: false, hostedByEevee: true });
});

app.post('/v1/chatgpt/sign-in', async (c) => {
  return c.json(
    {
      error: 'hosted_by_eevee',
      message: 'Chat and tasks are hosted by Eevee.',
    },
    410,
  );
});

app.post('/v1/chatgpt/sign-in/finish', async (c) => {
  return c.json(
    {
      error: 'hosted_by_eevee',
      message: 'Chat and tasks are hosted by Eevee.',
    },
    410,
  );
});

app.get('/v1/chatgpt/callback', async (c) => {
  return c.redirect('/settings');
});

app.delete('/v1/chatgpt', async (c) => {
  const user = c.get('user');
  await disconnectChatGpt(c.env, user.id);
  return c.json({ ok: true });
});

// --- Remote MCP Connections (shared by Eevee voice & delegated Tasks) ---

app.get('/v1/mcp/connections', async (c) => {
  const user = c.get('user');
  return c.json({ connections: await listMcpConnections(c.env, user.id) });
});

app.post('/v1/mcp/connections/verify', async (c) => {
  const user = c.get('user');
  const body = await readBody<{ force?: boolean }>(c);
  const result = await verifyMcpConnections(c.env, user.id, {
    force: body.force === true,
  });
  return c.json(result);
});

app.post('/v1/mcp/connections', async (c) => {
  const user = c.get('user');
  const body = await readBody<CloudMcpUpsertInput & Record<string, unknown>>(c);
  const connection = await upsertMcpConnection(c.env, user.id, {
    ...(typeof body.id === 'string' ? { id: body.id } : {}),
    name: typeof body.name === 'string' ? body.name : '',
    url: typeof body.url === 'string' ? body.url : '',
    ...(body.transport === 'http' || body.transport === 'sse' ? { transport: body.transport } : {}),
    ...(body.authMode === 'auto' || body.authMode === 'oauth' || body.authMode === 'token' || body.authMode === 'none'
      ? { authMode: body.authMode }
      : {}),
    ...(typeof body.authHeaderName === 'string' ? { authHeaderName: body.authHeaderName } : {}),
    ...(typeof body.oauthClientId === 'string' ? { oauthClientId: body.oauthClientId } : {}),
    ...(typeof body.oauthClientSecret === 'string' ? { oauthClientSecret: body.oauthClientSecret } : {}),
    ...(typeof body.oauthScopes === 'string' ? { oauthScopes: body.oauthScopes } : {}),
    ...(typeof body.authToken === 'string' ? { authToken: body.authToken } : {}),
    ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
    ...(Array.isArray(body.disabledTools) ? { disabledTools: body.disabledTools as string[] } : {}),
  });
  c.executionCtx.waitUntil(
    upsertServiceStakeOnWrite(c.env.DB, {
      userId: user.id,
      source: 'mcp',
      name: connection.name,
      url: connection.url,
    }).catch(() => {}),
  );
  return c.json({ connection });
});

app.patch('/v1/mcp/connections/:id', async (c) => {
  const user = c.get('user');
  const body = await readBody<{ name?: string; enabled?: boolean; disabledTools?: string[] }>(c);
  const connection = await patchMcpConnection(c.env, user.id, c.req.param('id'), {
    ...(typeof body.name === 'string' ? { name: body.name } : {}),
    ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
    ...(Array.isArray(body.disabledTools) ? { disabledTools: body.disabledTools } : {}),
  });
  return c.json({ connection });
});

app.delete('/v1/mcp/connections/:id', async (c) => {
  const user = c.get('user');
  const deleted = await deleteMcpConnection(c.env, user.id, c.req.param('id'));
  return c.json({ ok: true, deleted });
});

app.post('/v1/mcp/connections/:id/refresh', async (c) => {
  const user = c.get('user');
  const connection = await refreshMcpConnection(c.env, user.id, c.req.param('id'));
  return c.json({ connection });
});

app.post('/v1/mcp/connections/:id/oauth/start', async (c) => {
  const user = c.get('user');
  const body = await readBody<{ returnTo?: string }>(c);
  const returnTo = typeof body.returnTo === 'string' && body.returnTo.startsWith('/') ? body.returnTo : '/';
  return c.json(await startMcpOAuth(c.env, user.id, c.req.param('id'), c.req.url, returnTo));
});

app.post('/v1/mcp/connections/:id/oauth/signout', async (c) => {
  const user = c.get('user');
  const connection = await signOutMcpOAuth(c.env, user.id, c.req.param('id'));
  return c.json({ connection });
});

app.get('/v1/mcp/oauth/callback', async (c) => {
  const error = c.req.query('error');
  if (error) {
    const desc = c.req.query('error_description') || error;
    return c.redirect(`/?mcp_error=${encodeURIComponent(desc)}`);
  }
  const code = c.req.query('code') ?? '';
  const state = c.req.query('state') ?? '';
  if (!code || !state) return c.redirect('/?mcp_error=missing_code');
  try {
    const result = await completeMcpOAuth(c.env, state, code);
    const target = new URL(result.returnTo || '/', c.req.url);
    if (result.state === 'connected') {
      target.searchParams.set('mcp_connected', result.name);
    } else if (result.error) {
      target.searchParams.set('mcp_error', `${result.name}: ${result.error}`);
    }
    return c.redirect(`${target.pathname}${target.search}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'OAuth callback failed';
    return c.redirect(`/?mcp_error=${encodeURIComponent(msg)}`);
  }
});

// --- iPhone notifications ---

app.post('/v1/push/devices', async (c) => {
  const body = await readBody<{ token?: unknown; environment?: unknown }>(c);
  const { token, environment } = body;
  if (typeof token !== 'string' || !/^[0-9a-f]{64,200}$/i.test(token) || (environment !== 'sandbox' && environment !== 'production')) {
    return c.json({ error: 'invalid_push_device' }, 400);
  }
  await registerPushDevice(c.env.DB, c.get('user').id, token, environment);
  return c.json({ ok: true });
});

app.delete('/v1/push/devices/:token', async (c) => {
  await removePushDevice(c.env.DB, c.get('user').id, c.req.param('token'));
  return c.json({ ok: true });
});

// The phone app passes this as `returnTo` so its sign-in sheet closes itself when a connection is done.
app.get('/v1/mobile/return', (c) => c.redirect('eevee://connected'));

// --- Live Tool Execution (Eevee voice -> Cloud MCP tools & delegate_task) ---

app.post('/v1/tools/call', async (c) => {
  const user = c.get('user');
  const body = await readBody<{
    callId?: string;
    toolName?: string;
    input?: Record<string, unknown>;
    sessionId?: string;
    voiceAuth?: {
      verified?: boolean;
      speakerRole?: string;
      speakerLabel?: string;
      confidence?: number;
      voicedMs?: number;
    };
  }>(c);
  const callId = typeof body.callId === 'string' ? body.callId : crypto.randomUUID();
  const toolName = typeof body.toolName === 'string' ? body.toolName.trim() : '';
  const toolInput =
    typeof body.input === 'object' && body.input !== null && !Array.isArray(body.input)
      ? body.input
      : {};
  const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : 'voice';

  if (!toolName) {
    return c.json({
      callId,
      toolName: 'unknown',
      status: 'error',
      error: { code: 'invalid_request', message: 'toolName is required' },
      scheduling: 'WHEN_IDLE',
    });
  }

  // Server-side defense-in-depth: never execute a sensitive tool if the voice client
  // reported that speaker verification failed.
  if (body.voiceAuth?.verified === false && classifyToolSensitivity(toolName, toolInput).tier === 'sensitive') {
    const ownerName = user.name?.trim().split(/\s+/)[0] || 'the account owner';
    return c.json({
      callId,
      toolName,
      status: 'error',
      error: {
        code: 'voice_not_verified',
        message: `Blocked: only ${ownerName}'s verified voice can authorize this action.`,
      },
      scheduling: 'WHEN_IDLE',
    });
  }

  if (toolName === SEND_CHAT_MESSAGE_TOOL_NAME) {
    const reqLocation = extractLocationFromRequest(c.req.raw);
    const output = await executeSendChatFromVoice({
      env: c.env,
      userId: user.id,
      input: toolInput,
      callId,
      sessionId,
      ...(reqLocation ? { location: reqLocation } : {}),
      serverOrigin: new URL(c.req.url).origin,
      waitUntil: (p) => scheduleWaitUntil(c, p),
    });
    return c.json({
      callId,
      toolName,
      status: output.ok ? 'ok' : 'error',
      ...(!output.ok
        ? { error: { code: 'send_chat_failed', message: output.error ?? 'Could not send chat message.' } }
        : {}),
      output,
      scheduling: 'WHEN_IDLE',
    });
  }

  if (toolName === 'list_tasks') {
    const output = await searchUserTasks(c.env, user.id, {
      query: toolInput.query,
      taskId: toolInput.taskId,
      status: toolInput.status,
      limit: toolInput.limit,
    });
    return c.json({
      callId,
      toolName,
      status: 'ok',
      output,
      scheduling: 'WHEN_IDLE',
    });
  }

  if (toolName === 'delegate_task') {
    const description =
      typeof toolInput.task === 'string' && toolInput.task.trim()
        ? toolInput.task.trim()
        : typeof toolInput.description === 'string' && toolInput.description.trim()
          ? toolInput.description.trim()
          : '';
    if (!description) {
      return c.json({
        callId,
        toolName,
        status: 'error',
        error: { code: 'invalid_request', message: 'delegate_task requires a non-empty task description.' },
        scheduling: 'WHEN_IDLE',
      });
    }
    const urgency =
      toolInput.urgency === 'urgent' || toolInput.urgency === 'context_only' ? toolInput.urgency : 'routine';
    const requestedTarget: 'auto' | 'computer' | 'cloud' =
      toolInput.target === 'computer'
        ? 'computer'
        : toolInput.target === 'cloud' || toolInput.target === 'boat'
          ? 'cloud'
          : 'auto';

    let target: 'cloud' | 'computer' = 'cloud';
    let computerId: string | undefined;

    if (requestedTarget === 'computer') {
      const comp = await resolveDesktopComputerForTask(c.env.DB, user.id);
      if (!comp) {
        return c.json({
          callId,
          toolName,
          status: 'error',
          error: {
            code: 'computer_offline',
            message: 'No desktop computer is registered for computer-use tasks. Open the Eevee desktop app with Cua Driver installed and try again.',
          },
          scheduling: 'WHEN_IDLE',
        });
      }
      target = 'computer';
      computerId = comp.id;
    }

    const res = await taskStub(c.env, user.id).fetch('https://task-coordinator/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        userId: user.id,
        description,
        ...(typeof toolInput.title === 'string' ? { title: toolInput.title } : {}),
        target,
        ...(computerId ? { computerId } : {}),
        sessionId,
        urgency,
      }),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      return c.json({
        callId,
        toolName,
        status: 'error',
        error: {
          code: typeof data.error === 'string' ? data.error : 'task_failed',
          message: typeof data.message === 'string' ? data.message : 'Could not start background task.',
        },
        scheduling: 'WHEN_IDLE',
      });
    }
    return c.json({
      callId,
      toolName,
      status: 'ok',
      output: data,
      scheduling: urgency === 'urgent' ? 'INTERRUPT' : 'WHEN_IDLE',
    });
  }

  if (isTimerReflexToolName(toolName)) {
    const output = await executeServerTimerTool(c.env, user.id, toolName, toolInput);
    const errMsg = typeof output.error === 'string' ? output.error : undefined;
    return c.json({
      callId,
      toolName,
      status: errMsg && output.ok !== false ? 'error' : 'ok',
      ...(errMsg && output.ok !== false ? { error: { code: 'invalid_request', message: errMsg } } : {}),
      output,
      scheduling: 'WHEN_IDLE',
    });
  }

  if (toolName === 'web_search') {
    const query = typeof toolInput.query === 'string' ? toolInput.query.trim() : '';
    if (!query) {
      return c.json({
        callId,
        toolName,
        status: 'error',
        error: { code: 'invalid_request', message: 'web_search requires a non-empty query.' },
        scheduling: 'WHEN_IDLE',
      });
    }
    const geminiKey = c.env.GEMINI_API_KEY?.trim() || '';
    const exaApiKey = c.env.EXA_API_KEY?.trim() || undefined;
    const output = await runEdgeWebSearch(geminiKey, query, {
      model: LIGHT_UTILITY_MODEL,
      ...(exaApiKey ? { exaApiKey } : {}),
      ...(c.env.DB ? { db: c.env.DB } : {}),
    });
    const errMsg = typeof output.error === 'string' ? output.error : undefined;
    return c.json({
      callId,
      toolName,
      status: errMsg ? 'error' : 'ok',
      ...(errMsg ? { error: { code: 'web_search_failed', message: errMsg } } : {}),
      output,
      scheduling: 'WHEN_IDLE',
    });
  }

  if (isPlacesReflexToolName(toolName)) {
    const reqLocation = extractLocationFromRequest(c.req.raw);
    const output = await executePlacesTool(c.env, user.id, toolName, toolInput, {
      ...(reqLocation ? { location: reqLocation } : {}),
    });
    const errMsg = typeof output.error === 'string' ? output.error : undefined;
    return c.json({
      callId,
      toolName,
      status: errMsg ? 'error' : 'ok',
      ...(errMsg ? { error: { code: 'places_lookup_failed', message: errMsg } } : {}),
      output,
      scheduling: 'WHEN_IDLE',
    });
  }

  if (toolName === 'schedule_check_in' || toolName === 'list_check_ins' || toolName === 'cancel_check_in') {
    if (!c.env.TEXT_SESSIONS) {
      return c.json({
        callId,
        toolName,
        status: 'error',
        error: { code: 'proactive_unavailable', message: 'Follow-ups are temporarily unavailable.' },
        scheduling: 'WHEN_IDLE',
      });
    }
    const stub = textSessionStub(c.env, user.id);
    if (toolName === 'schedule_check_in') {
      const res = await stub.fetch('https://text-session/proactive/watches', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          userId: user.id,
          title: toolInput.title,
          details: toolInput.details,
          dueAtIso: toolInput.dueAtIso,
          ...(toolInput.inMinutes !== undefined ? { inMinutes: toolInput.inMinutes } : {}),
          ...(toolInput.inSeconds !== undefined ? { inSeconds: toolInput.inSeconds } : {}),
          ...(toolInput.condition !== undefined ? { condition: toolInput.condition } : {}),
          ...(toolInput.kind !== undefined ? { kind: toolInput.kind } : {}),
          ...(toolInput.repeatEveryMinutes !== undefined ? { repeatEveryMinutes: toolInput.repeatEveryMinutes } : {}),
          ...(toolInput.repeatEveryHours !== undefined ? { repeatEveryHours: toolInput.repeatEveryHours } : {}),
          ...(toolInput.expiresAtIso !== undefined ? { expiresAtIso: toolInput.expiresAtIso } : {}),
          ...(toolInput.resolveOnTrigger !== undefined ? { resolveOnTrigger: toolInput.resolveOnTrigger } : {}),
          ...(toolInput.notifyOnExpiry !== undefined ? { notifyOnExpiry: toolInput.notifyOnExpiry } : {}),
          ...(toolInput.sourceRef !== undefined ? { sourceRef: toolInput.sourceRef } : {}),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok || data.ok === false) {
        return c.json({
          callId,
          toolName,
          status: 'error',
          error: {
            code: 'invalid_request',
            message: typeof data.error === 'string' ? data.error : 'Could not set up follow-up.',
          },
          scheduling: 'WHEN_IDLE',
        });
      }
      return c.json({
        callId,
        toolName,
        status: 'ok',
        output: {
          ...data,
          note: 'Saved quietly. Confirm briefly in plain language without mentioning watches, check-ins, or tools.',
        },
        scheduling: 'WHEN_IDLE',
      });
    }
    if (toolName === 'list_check_ins') {
      const res = await stub.fetch('https://text-session/proactive/watches');
      const data = (await res.json().catch(() => ({ watches: [] }))) as Record<string, unknown>;
      return c.json({
        callId,
        toolName,
        status: 'ok',
        output: data,
        scheduling: 'WHEN_IDLE',
      });
    }
    const checkInId = typeof toolInput.checkInId === 'string' ? toolInput.checkInId.trim() : '';
    if (!checkInId) {
      return c.json({
        callId,
        toolName,
        status: 'error',
        error: { code: 'invalid_request', message: 'checkInId is required.' },
        scheduling: 'WHEN_IDLE',
      });
    }
    const delUrl = new URL(`https://text-session/proactive/watches/${encodeURIComponent(checkInId)}`);
    delUrl.searchParams.set('userId', user.id);
    const res = await stub.fetch(delUrl.toString(), { method: 'DELETE' });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return c.json({
      callId,
      toolName,
      status: res.ok ? 'ok' : 'error',
      output: data,
      scheduling: 'WHEN_IDLE',
    });
  }

  if (isMemoryToolName(toolName)) {
    const engine = new MemoryEngine(c.env.DB, user.id);
    const outcome = await executeMemoryTool(engine, toolName, toolInput, sessionId);
    if (outcome.isError) {
      const errMsg =
        typeof outcome.result === 'object' &&
        outcome.result !== null &&
        'error' in outcome.result &&
        typeof (outcome.result as { error?: unknown }).error === 'string'
          ? (outcome.result as { error: string }).error
          : 'Memory tool failed';
      return c.json({
        callId,
        toolName,
        status: 'error',
        error: { code: 'memory_tool_error', message: errMsg },
        output: outcome.result,
        scheduling: 'WHEN_IDLE',
      });
    }
    return c.json({
      callId,
      toolName,
      status: 'ok',
      output: outcome.result,
      scheduling: 'WHEN_IDLE',
    });
  }

  const mcpResult = await callCloudMcpTool(c.env, user.id, toolName, toolInput, {
    waitUntil: (p) => scheduleWaitUntil(c, p),
  });
  if (mcpResult !== null) {
    if (mcpResult.isError) {
      const errMsg =
        typeof mcpResult.result === 'object' &&
        mcpResult.result !== null &&
        'error' in mcpResult.result &&
        typeof (mcpResult.result as { error?: unknown }).error === 'string'
          ? (mcpResult.result as { error: string }).error
          : 'MCP tool call failed';
      return c.json({
        callId,
        toolName,
        status: 'error',
        error: { code: 'mcp_tool_error', message: errMsg },
        output: mcpResult.result,
        scheduling: 'WHEN_IDLE',
      });
    }
    return c.json({
      callId,
      toolName,
      status: 'ok',
      output: mcpResult.result,
      scheduling: 'WHEN_IDLE',
    });
  }

  return c.json({
    callId,
    toolName,
    status: 'error',
    error: { code: 'unknown_tool', message: `Tool "${toolName}" is not available.` },
    scheduling: 'WHEN_IDLE',
  });
});

// --- 1Password (1Password for Agents OAuth + Service Account) ---

app.get('/v1/onepassword/status', async (c) => {
  const user = c.get('user');
  return c.json(await getOnePasswordStatus(c.env, user.id));
});

app.post('/v1/onepassword/connect', async (c) => {
  const user = c.get('user');
  const body = await readBody<{ returnTo: string }>(c);
  const returnTo = typeof body.returnTo === 'string' && body.returnTo.startsWith('/') ? body.returnTo : '/';
  return c.json(await createOnePasswordAuthorizeUrl(c.env, user.id, c.req.url, returnTo));
});

app.post('/v1/onepassword/callback', async (c) => {
  const user = c.get('user');
  const body = await readBody<{
    code: string;
    state: string;
    integrationKey?: string;
    baseUrl?: string;
  }>(c);
  const result = await completeOnePasswordCallback(c.env, user.id, {
    code: body.code ?? '',
    state: body.state ?? '',
    integrationKey: body.integrationKey,
    baseUrl: body.baseUrl,
    requestUrl: c.req.url,
  });
  return c.json({ ok: true, returnTo: result.returnTo });
});

app.put('/v1/onepassword/service-account', async (c) => {
  const user = c.get('user');
  const body = await readBody<{ token: string }>(c);
  await connectOnePasswordServiceAccount(c.env, user.id, body.token ?? '');
  return c.json({ ok: true, status: await getOnePasswordStatus(c.env, user.id) });
});

app.delete('/v1/onepassword', async (c) => {
  const user = c.get('user');
  await disconnectOnePassword(c.env, user.id);
  return c.json({ ok: true });
});

// --- Eevee Vault (logins, cards, secrets, notes — write-only encrypted storage) ---

app.use('/v1/vault', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
});
app.use('/v1/vault/*', async (c, next) => {
  await next();
  c.header('Cache-Control', 'no-store');
});

app.get('/v1/vault', async (c) => {
  const user = c.get('user');
  return c.json({ items: await listVault(c.env, user.id) });
});

app.post('/v1/vault', async (c) => {
  const user = c.get('user');
  const body = await readBody<Record<string, unknown>>(c);
  const item = await createVaultItem(c.env, user.id, body);
  c.executionCtx.waitUntil(
    upsertServiceStakeOnWrite(c.env.DB, {
      userId: user.id,
      source: 'vault',
      name: item.title,
      url: item.url,
    }).catch(() => {}),
  );
  return c.json({ item }, 201);
});

app.patch('/v1/vault/:id', async (c) => {
  const user = c.get('user');
  const body = await readBody<Record<string, unknown>>(c);
  const item = await updateVaultItem(c.env, user.id, c.req.param('id'), body);
  c.executionCtx.waitUntil(
    upsertServiceStakeOnWrite(c.env.DB, {
      userId: user.id,
      source: 'vault',
      name: item.title,
      url: item.url,
    }).catch(() => {}),
  );
  return c.json({ item });
});

app.delete('/v1/vault/:id', async (c) => {
  const user = c.get('user');
  await deleteVaultItem(c.env, user.id, c.req.param('id'));
  return c.json({ ok: true });
});

// --- Per-User Encrypted Secrets ---

app.get('/v1/secrets', async (c) => {
  const user = c.get('user');
  return c.json({ secrets: await listSecretNames(c.env, user.id) });
});

app.put('/v1/secrets', async (c) => {
  const user = c.get('user');
  const body = await readBody<{ name: string; value: string }>(c);
  const name = body.name?.trim() ?? '';
  const value = body.value?.trim() ?? '';
  const hostedMsg = hostedSecretRejectedMessage(name);
  if (hostedMsg) {
    return c.json({ error: 'hosted_by_eevee', message: hostedMsg }, 400);
  }
  if (!(ALLOWED_USER_SECRETS as readonly string[]).includes(name) || !value) {
    return c.json({ error: 'invalid_request', message: 'Valid secret name and non-empty value are required' }, 400);
  }
  const wrongKey = wrongProviderKeyMessage(name, value);
  if (wrongKey) return c.json({ error: 'wrong_provider_key', message: wrongKey }, 400);
  await setSecret(c.env, user.id, name, value);
  return c.json({ ok: true, name });
});

app.delete('/v1/secrets/:name', async (c) => {
  const user = c.get('user');
  const deleted = await deleteSecret(c.env, user.id, c.req.param('name'));
  return c.json({ ok: true, deleted });
});

// --- Hosted Gemini Live Ephemeral Token & Cloud Voice Interactions ---

const handleToken = async (c: { get: (k: 'user') => AuthedUser; env: Env; json: (d: unknown, s?: number) => Response }) => {
  const user = c.get('user');
  await assertHostedEntitlement(c.env.DB, user.id, EEVEE_PLAN.rates.voiceGeminiPerMinute);
  return c.json(await mintEphemeralToken(c.env));
};
app.post('/token', handleToken);
app.post('/v1/live/token', handleToken);

app.post('/v1/dictation/session', async (c) => {
  const user = c.get('user');
  await assertHostedEntitlement(c.env.DB, user.id, EEVEE_PLAN.rates.dictationPerMinute);
  const body = await readBody<{ languages?: unknown; idempotencyKey?: string }>(c);
  const languages = Array.isArray(body.languages) ? body.languages : [];
  try {
    const grant = await mintDictationGrant(c.env, { userId: user.id, languages });
    const reqKey =
      (typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()) ||
      c.req.header('x-idempotency-key')?.trim() ||
      grant.token;
    const metered = await recordUsageEvent(c.env.DB, {
      userId: user.id,
      idempotencyKey: `dictation:${reqKey}`,
      kind: 'dictation',
      credits: computeDictationCredits(60),
      rawQuantity: 60,
      model: grant.model,
      meta: { languages: grant.languages },
    }).catch(() => null);
    if (metered) {
      maybeScheduleBulkFlush(c.env, user.id, metered.pendingCount, (p) => scheduleWaitUntil(c, p));
    }
    return c.json(grant);
  } catch (err) {
    if (err instanceof DictationError) {
      return c.json({ error: err.code, message: err.message }, err.status as 400 | 429 | 502 | 503);
    }
    throw err;
  }
});

app.get('/v1/live/status', async (c) => {
  const user = c.get('user');
  const [status, billing] = await Promise.all([
    getCloudVoiceStatus(c.env, user.id),
    getBillingSummary(c.env.DB, user.id).catch(() => null),
  ]);
  return c.json({
    ...status,
    ready: status.ready && (billing ? billing.canUseHosted : true),
    ...(billing ? { billing } : {}),
  });
});

app.post('/v1/live/interactions', async (c) => {
  const user = c.get('user');
  const body = await readBody<CloudLiveInteractionInput & Record<string, unknown>>(c);
  // Voice model is platform-controlled (GPT-Live); client model overrides are ignored.
  const voiceModel = hostedVoiceModel(c.env);
  const minVoiceCredits = isOpenAiLiveModel(voiceModel)
    ? EEVEE_PLAN.rates.voiceOpenAiPerMinute
    : EEVEE_PLAN.rates.voiceGeminiPerMinute;
  await assertHostedEntitlement(c.env.DB, user.id, minVoiceCredits);

  const location = extractLocationFromRequest(c.req.raw);
  if (location) {
    scheduleWaitUntil(c, saveUserLocation(c.env.DB, user.id, location));
  }
  let speakerRecognition = body.speakerRecognition;
  if (!speakerRecognition) {
    const voiceProfile = await loadVoiceProfile(c.env, user.id).catch(() => null);
    speakerRecognition = {
      enabled: true,
      ownerName: voiceProfile?.label || user.name?.trim().split(/\s+/)[0] || 'the account owner',
      enrolled: voiceProfile !== null,
      protectSensitiveTools: voiceProfile ? voiceProfile.requireVoiceAuth : false,
    };
  }
  const grant = await createCloudLiveInteraction(c.env, user.id, {
    ...body,
    model: voiceModel,
    speakerRecognition,
    ...(location ? { location } : {}),
    waitUntil: (p) => scheduleWaitUntil(c, p),
  });

  await recordVoiceSessionStart(c.env, {
    interactionId: grant.interactionId,
    userId: user.id,
    provider: grant.provider,
    model: grant.model,
    waitUntil: (p) => scheduleWaitUntil(c, p),
  }).catch(() => {});

  return c.json(grant);
});

app.post('/v1/live/interactions/:id/revoke', async (c) => {
  const user = c.get('user');
  const interactionId = c.req.param('id');
  const body = await readBody<{ authToken?: string; durationSeconds?: number }>(c);
  if (typeof body.authToken === 'string' && body.authToken.trim()) {
    await revokeCloudLiveToken(c.env, user.id, interactionId, body.authToken);
  }
  const settled = await settleVoiceSessionUsage(c.env, {
    interactionId,
    userId: user.id,
    ...(typeof body.durationSeconds === 'number' ? { durationSeconds: body.durationSeconds } : {}),
    waitUntil: (p) => scheduleWaitUntil(c, p),
  }).catch(() => null);
  return c.json({ ok: true, ...(settled ? { usage: settled } : {}) });
});

app.post('/v1/live/interactions/:id/end', async (c) => {
  const user = c.get('user');
  const interactionId = c.req.param('id');
  const body = await readBody<{ durationSeconds?: number; authToken?: string }>(c);
  if (typeof body.authToken === 'string' && body.authToken.trim()) {
    await revokeCloudLiveToken(c.env, user.id, interactionId, body.authToken);
  }
  const settled = await settleVoiceSessionUsage(c.env, {
    interactionId,
    userId: user.id,
    ...(typeof body.durationSeconds === 'number' ? { durationSeconds: body.durationSeconds } : {}),
    waitUntil: (p) => scheduleWaitUntil(c, p),
  });
  return c.json({ ok: true, usage: settled });
});

app.post('/v1/agent/generate', async (c) => {
  const user = c.get('user');
  await assertHostedEntitlement(c.env.DB, user.id, EEVEE_PLAN.rates.chatMinCredits);
  const body = await readBody<{
    model?: string;
    contents?: unknown[];
    systemInstruction?: unknown;
    tools?: unknown[];
    generationConfig?: Record<string, unknown>;
    idempotencyKey?: string;
  }>(c);

  if (!Array.isArray(body.contents) || body.contents.length === 0) {
    return c.json({ error: 'invalid_request', message: 'contents array is required' }, 400);
  }

  const extractSystemText = (sys: unknown): string => {
    if (typeof sys === 'string') return sys;
    if (sys && typeof sys === 'object' && Array.isArray((sys as { parts?: unknown[] }).parts)) {
      return ((sys as { parts: Array<{ text?: unknown }> }).parts)
        .map((p) => (typeof p?.text === 'string' ? p.text : ''))
        .filter(Boolean)
        .join('\n');
    }
    return '';
  };

  // Prefer OpenAI `gpt-6.1-terra` ($1.00/$5.00, 30m cache, computer-use tuned) when OPENAI_API_KEY
  // is configured and no non-default CHAT_MODEL override is set; fall back cleanly to Gemini Helium.
  const customChatModel = c.env.CHAT_MODEL?.trim();
  const hasCustomOverride = Boolean(customChatModel && customChatModel !== DEFAULT_EDGE_CHAT_MODEL);
  const openAiKey = !hasCustomOverride
    ? await resolveOpenAiApiKey(c.env, user.id).catch(() => undefined)
    : undefined;
  let model = hostedChatModel(c.env);
  let parsed: Record<string, unknown> | null = null;

  if (openAiKey) {
    const requestedThinking = (
      body.generationConfig as { thinkingConfig?: { thinkingLevel?: unknown } } | undefined
    )?.thinkingConfig?.thinkingLevel;
    const cuaThinkingLevel: 'minimal' | 'low' | 'medium' | 'high' =
      requestedThinking === 'minimal' ||
      requestedThinking === 'low' ||
      requestedThinking === 'medium' ||
      requestedThinking === 'high'
        ? requestedThinking
        : 'medium';
    const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
    const oaiRes = await callOpenAiRound({
      openaiApiKey: openAiKey,
      model: STANDARD_CHAT_MODEL,
      thinkingLevel: cuaThinkingLevel,
      systemInstruction: extractSystemText(body.systemInstruction),
      contents: body.contents as GeminiContent[],
      ...(hasTools ? { tools: body.tools as Array<Record<string, unknown>> } : { cacheControlOff: true }),
      ...(hasTools ? { promptCacheKey: `user:${user.id}:cua` } : {}),
      signal: AbortSignal.timeout(45_000),
    });
    if (oaiRes.ok) {
      model = STANDARD_CHAT_MODEL;
      parsed = oaiRes.data as unknown as Record<string, unknown>;
    } else {
      console.warn('[agent/generate] openai fallback to gemini', oaiRes.status, oaiRes.message);
    }
  }

  if (!parsed) {
    const apiKey = await resolveVoiceKey(c.env, user.id);
    const payload: Record<string, unknown> = {
      contents: withoutOpenAiParts(body.contents as GeminiContent[]),
    };
    if (body.systemInstruction !== undefined) {
      payload.systemInstruction = body.systemInstruction;
    }
    if (Array.isArray(body.tools) && body.tools.length > 0) {
      payload.tools = body.tools;
    }
    // Without a level Helium thinks at `high` on every step of a computer task. Google recommends
    // `medium` for latency-sensitive tool calls. The desktop app sends none; a client's own level wins.
    payload.generationConfig = {
      ...(supportsThinkingLevel(model) ? { thinkingConfig: { thinkingLevel: 'medium' } } : {}),
      ...(body.generationConfig && typeof body.generationConfig === 'object' && !Array.isArray(body.generationConfig)
        ? body.generationConfig
        : {}),
    };

    const upstream = await fetch(
      `${LIVE_INTERACTIONS_API_BASE}/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(payload),
      },
    );

    const text = await upstream.text().catch(() => '');
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = null;
    }

    if (!upstream.ok) {
      const errObj = parsed && typeof parsed.error === 'object' && parsed.error !== null
        ? (parsed.error as Record<string, unknown>)
        : null;
      const message =
        (errObj && typeof errObj.message === 'string' ? errObj.message : '') ||
        text.slice(0, 300) ||
        `Gemini request failed (${upstream.status})`;
      return c.json(
        { error: 'upstream_error', message, status: upstream.status },
        upstream.status as 400 | 401 | 403 | 404 | 429 | 500 | 502 | 503,
      );
    }
  }

  const usageMeta = parsed?.usageMetadata as GeminiUsageMetadata | undefined;
  const agentUsage = extractGeminiUsage(usageMeta, model);
  if (agentUsage.inputTokens > 0 || agentUsage.outputTokens > 0) {
    logLlmUsage({
      feature: 'agent_turn',
      model,
      userId: user.id,
      usage: agentUsage,
    });
  }
  const credits = computeChatTurnCredits({
    inputTokens: agentUsage.inputTokens,
    outputTokens: agentUsage.outputTokens,
    roundsUsed: 1,
  });
  const reqKey =
    (typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()) ||
    c.req.header('x-idempotency-key')?.trim() ||
    crypto.randomUUID();
  const metered = await recordUsageEvent(c.env.DB, {
    userId: user.id,
    idempotencyKey: `agent:${reqKey}`,
    kind: 'chat',
    credits,
    rawQuantity: agentUsage.totalTokens,
    model,
    meta: { source: 'agent_turn', usage: agentUsage },
  }).catch(() => null);
  if (metered) {
    maybeScheduleBulkFlush(c.env, user.id, metered.pendingCount, (p) => scheduleWaitUntil(c, p));
  }

  return c.json(parsed ?? {});
});

app.post('/v1/chat/send', async (c) => {
  const user = c.get('user');
  const body = await readBody<{
    id?: string;
    replyId?: string;
    text?: string;
    at?: number;
    replyTo?: unknown;
    images?: unknown;
    attachments?: unknown;
    mode?: 'auto' | 'fast' | 'deep';
    timeZone?: string;
    desktopContext?: unknown;
  }>(c);

  const id = typeof body.id === 'string' && body.id.trim() ? body.id.trim().slice(0, 128) : crypto.randomUUID();
  const rawText = typeof body.text === 'string' ? body.text.trim().slice(0, 64_000) : '';
  const replyTo = parseReplyTo(body.replyTo);
  const createdAt = typeof body.at === 'number' && Number.isFinite(body.at) ? Math.trunc(body.at) : Date.now();
  const deviceId = c.req.header('x-eevee-device-id')?.trim() || undefined;
  const mode = body.mode === 'deep' ? 'deep' : body.mode === 'fast' ? 'fast' : 'auto';
  const desktopContext = normalizeDesktopContext(body.desktopContext);

  const linkedImages: StoredChatImage[] = await resolveUploadedChatImages(c.env.DB, user.id, id, body.images);
  const inlineImages: StoredChatImage[] =
    linkedImages.length === 0 ? await saveChatImages(c.env, user.id, id, body.attachments) : [];
  const images = linkedImages.length > 0 ? linkedImages : inlineImages;
  const text = rawText || (images.length > 0 ? ATTACHMENT_ONLY_TEXT : '');

  if (!text && images.length === 0) {
    return c.json({ error: 'invalid_request', message: 'Message text or attachment is required.' }, 400);
  }

  // Enforce active Eevee subscription & remaining usage allowance before accepting the turn.
  await assertHostedEntitlement(c.env.DB, user.id, EEVEE_PLAN.rates.chatMinCredits);

  const apiKey = await resolveVoiceKey(c.env, user.id).catch(() => undefined);
  if (!apiKey) {
    throw new TokenNotConfiguredError('Hosted chat is temporarily unavailable on this server.');
  }

  const cfLocation = extractLocationFromRequest(c.req.raw);
  if (cfLocation) {
    scheduleWaitUntil(c, saveUserLocation(c.env.DB, user.id, cfLocation));
  }

  await ensureChatMessagesTable(c.env.DB);
  const meta =
    replyTo || images.length > 0
      ? {
          ...(replyTo ? { replyTo } : {}),
          ...(images.length > 0 ? { images } : {}),
        }
      : undefined;

  await c.env.DB.prepare(
    `insert into chat_messages (id, user_id, role, text, source, error, meta_json, created_at)
     values (?, ?, 'user', ?, 'text', null, ?, ?)
     on conflict(id) do update set
       text = excluded.text,
       error = null,
       meta_json = case when json_extract(excluded.meta_json, '$.images') is not null
         or json_extract(excluded.meta_json, '$.replyTo') is not null
         then excluded.meta_json else chat_messages.meta_json end
     where chat_messages.user_id = excluded.user_id`,
  )
    .bind(id, user.id, text, meta ? JSON.stringify(meta) : null, createdAt)
    .run();

  const savedMessage = {
    id,
    role: 'user' as const,
    text,
    source: 'text' as const,
    ...(meta ? { meta } : {}),
    at: createdAt,
  };

  broadcastChatEvent(c, user.id, { type: 'chat.upsert', messages: [savedMessage] }, deviceId);

  const serverOrigin = new URL(c.req.url).origin;
  const replyId = typeof body.replyId === 'string' && body.replyId.trim() ? body.replyId.trim().slice(0, 128) : crypto.randomUUID();
  let turn: { id: string; userMessageId: string; replyId: string; status: string } = {
    id,
    userMessageId: id,
    replyId,
    status: 'queued',
  };

  if (c.env.TEXT_SESSIONS) {
    const stub = c.env.TEXT_SESSIONS.get(c.env.TEXT_SESSIONS.idFromName(`user:${user.id}`));
    const enqRes = await stub.fetch('https://text-session/chat/enqueue', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        userId: user.id,
        userMessageId: id,
        replyId,
        mode,
        ...(typeof body.timeZone === 'string' && body.timeZone.trim() ? { timeZone: body.timeZone.trim() } : {}),
        ...(cfLocation ? { location: cfLocation } : {}),
        serverOrigin,
        ...(desktopContext ? { desktopContext } : {}),
        ...(deviceId ? { deviceId } : {}),
      }),
    });
    if (!enqRes.ok) {
      return c.json({ error: 'enqueue_failed', message: 'Could not queue message turn.' }, 503);
    }
    const enqJson = (await enqRes.json()) as {
      turn?: { id: string; userMessageId: string; replyId: string; status: string };
    };
    if (enqJson.turn) turn = enqJson.turn;
  } else {
    // Fallback for minimal test environments without TEXT_SESSIONS DO binding.
    scheduleWaitUntil(
      c,
      executeDurableChatTurn({
        env: c.env,
        userId: user.id,
        userMessageId: id,
        replyId,
        mode,
        ...(typeof body.timeZone === 'string' && body.timeZone.trim() ? { timeZone: body.timeZone.trim() } : {}),
        ...(cfLocation ? { location: cfLocation } : {}),
        serverOrigin,
        ...(desktopContext ? { desktopContext } : {}),
        waitUntil: (p) => scheduleWaitUntil(c, p),
      }).catch(() => undefined),
    );
  }

  return c.json({
    ok: true,
    status: 'accepted',
    message: savedMessage,
    turn,
  });
});

app.post('/v1/chat/stream', async (c) => {
  const user = c.get('user');
  const body = await readBody<{
    messages: Array<{
      id?: string;
      role: 'user' | 'model';
      text: string;
      replyTo?: ReplyTo;
      attachmentIds?: string[];
      attachments?: Array<{ mimeType: string; dataBase64: string }>;
    }>;
    mode?: 'auto' | 'fast' | 'deep';
    systemInstruction?: string;
    timeZone?: string;
    sessionId?: string;
    turnId?: string;
    desktopContext?: unknown;
  }>(c);

  const rawMessages = Array.isArray(body.messages) ? body.messages : [];
  const desktopContext = normalizeDesktopContext(body.desktopContext);
  if (rawMessages.length === 0) {
    return c.json({ error: 'invalid_request', message: 'messages array is required' }, 400);
  }

  // Enforce active Eevee subscription & remaining usage allowance before invoking hosted chat.
  await assertHostedEntitlement(c.env.DB, user.id, EEVEE_PLAN.rates.chatMinCredits);

  const cfLocation = extractLocationFromRequest(c.req.raw);
  if (cfLocation) {
    scheduleWaitUntil(c, saveUserLocation(c.env.DB, user.id, cfLocation));
  }

  // Hosted chat uses Eevee's server GEMINI_API_KEY only (no user API keys or ChatGPT chat OAuth).
  const [settingsRow, apiKey] = await Promise.all([
    c.env.DB.prepare('select settings_json from user_settings where user_id = ?')
      .bind(user.id)
      .first<{ settings_json: string }>()
      .catch(() => null),
    resolveVoiceKey(c.env, user.id).catch(() => undefined),
  ]);
  const parsedSettings = parseSettingsJson(settingsRow?.settings_json);

  if (!apiKey) {
    throw new TokenNotConfiguredError('Hosted chat is temporarily unavailable on this server.');
  }

  const lastUserMsgId = [...rawMessages].reverse().find((m) => m.role === 'user' && typeof m.id === 'string' && m.id.trim())?.id?.trim();
  const chatTurnId =
    (typeof body.turnId === 'string' && body.turnId.trim()) ||
    c.req.header('x-idempotency-key')?.trim() ||
    lastUserMsgId ||
    crypto.randomUUID();

  const mode = body.mode === 'deep' ? 'deep' : body.mode === 'fast' ? 'fast' : 'auto';
  const resolvedLocation = cfLocation ?? parseStoredLocation(parsedSettings.lastLocation);
  const serverOrigin = new URL(c.req.url).origin;
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const startedAt = Date.now();
      let streamedChars = 0;
      const sendData = (obj: Record<string, unknown>) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
      };

      try {
        const result = await runUnifiedChatTurn({
          env: c.env,
          userId: user.id,
          apiKey,
          messages: await withStoredChatImages(c.env, user.id, rawMessages).catch(() => rawMessages),
          mode,
          location: resolvedLocation,
          ...(typeof body.systemInstruction === 'string' ? { systemInstruction: body.systemInstruction } : {}),
          ...(typeof body.timeZone === 'string' ? { timeZone: body.timeZone } : {}),
          ...(typeof body.sessionId === 'string' ? { sessionId: body.sessionId } : {}),
          ...(desktopContext ? { desktopContext } : {}),
          serverOrigin,
          onTextDelta: (delta) => {
            if (!delta) return;
            streamedChars += delta.length;
            sendData({
              candidates: [{ content: { role: 'model', parts: [{ text: delta }] } }],
            });
          },
          waitUntil: (p) => scheduleWaitUntil(c, p),
        });

        const telemetry = {
          modelUsed: result.modelUsed,
          thinkingLevel: result.thinkingLevel,
          ok: result.ok,
          replyChars: result.reply.length,
          streamedChars,
          roundsUsed: result.roundsUsed,
          toolCallsUsed: result.toolCallsUsed,
          linksCount: result.links?.length ?? 0,
          tasksCount: result.startedTasks.length,
          inputRequestsCount: result.inputRequests.length,
          mcpRequestsCount: result.mcpRequests?.length ?? 0,
          durationMs: Date.now() - startedAt,
          ...(result.error ? { error: result.error } : {}),
        };

        if (!result.ok) {
          console.error('[chat/stream] failed', JSON.stringify(telemetry));
          sendData({
            error: 'upstream_error',
            message: result.error ?? 'Chat agent failed.',
            candidates:
              streamedChars === 0 && result.error
                ? [{ content: { role: 'model', parts: [{ text: '' }] } }]
                : [],
          });
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
          return;
        }

        const turnMessages = result.messages ?? [];
        const hasVisibleOutcome =
          streamedChars > 0 ||
          result.reply.trim().length > 0 ||
          turnMessages.length > 0 ||
          (result.links?.length ?? 0) > 0 ||
          result.startedTasks.length > 0 ||
          result.inputRequests.length > 0 ||
          (result.mcpRequests?.length ?? 0) > 0;
        if (!hasVisibleOutcome) {
          console.error('[chat/stream] empty_reply', JSON.stringify(telemetry));
          sendData({
            error: 'empty_reply',
            message: 'Model returned an empty response. Try again.',
          });
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
          return;
        }
        if (streamedChars === 0 && turnMessages.length > 0) {
          const fallbackText = turnMessages.map((m) => m.text).join('\n\n');
          streamedChars += fallbackText.length;
          sendData({
            candidates: [{ content: { role: 'model', parts: [{ text: fallbackText }] } }],
          });
        }

        const chatCredits = computeChatTurnCredits({
          inputTokens: result.usage?.inputTokens ?? 0,
          outputTokens: result.usage?.outputTokens ?? 0,
          roundsUsed: result.roundsUsed,
        });
        const metered = await recordUsageEvent(c.env.DB, {
          userId: user.id,
          idempotencyKey: `chat:${chatTurnId}`,
          kind: 'chat',
          credits: chatCredits,
          rawQuantity: (result.usage?.inputTokens ?? 0) + (result.usage?.outputTokens ?? 0),
          model: result.modelUsed,
          meta: {
            turnId: chatTurnId,
            roundsUsed: result.roundsUsed,
            toolCallsUsed: result.toolCallsUsed,
            ...(result.usage ? { usage: result.usage } : {}),
          },
        }).catch(() => null);
        if (metered) {
          maybeScheduleBulkFlush(c.env, user.id, metered.pendingCount, (p) => scheduleWaitUntil(c, p));
        }

        console.info('[chat/stream] done', JSON.stringify(telemetry));

        const finalPayload: Record<string, unknown> = {
          ...(streamedChars === 0 && result.reply
            ? {
                candidates: [
                  {
                    content: {
                      role: 'model',
                      parts: [{ text: result.reply }],
                    },
                  },
                ],
              }
            : {}),
          ...(result.searchQueries.length > 0
            ? { groundingMetadata: { webSearchQueries: result.searchQueries } }
            : {}),
          eeveeMeta: {
            modelUsed: result.modelUsed,
            thinkingLevel: result.thinkingLevel,
            startedTasks: result.startedTasks,
            ...(result.inputRequests.length > 0 ? { inputRequests: result.inputRequests } : {}),
            ...(result.mcpRequests && result.mcpRequests.length > 0 ? { mcpRequests: result.mcpRequests } : {}),
            ...(result.replyTo ? { replyTo: result.replyTo } : {}),
            ...(result.links && result.links.length > 0 ? { links: result.links } : {}),
            ...(result.clientActions && result.clientActions.length > 0 ? { clientActions: result.clientActions } : {}),
          },
        };
        sendData(finalPayload);
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Chat stream failed.';
        sendData({ error: 'upstream_error', message: msg });
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    },
  });
});

let chatMessagesTableReady = false;
async function ensureChatMessagesTable(db: D1Database): Promise<void> {
  if (chatMessagesTableReady) return;
  await db
    .prepare(
      `create table if not exists chat_messages (
        id text primary key,
        user_id text not null,
        role text not null,
        text text not null default '',
        source text not null default 'text',
        error text,
        meta_json text,
        created_at integer not null
      )`,
    )
    .run();
  await ensureD1Columns(db, 'chat_messages', [['meta_json', 'text']]);
  await db
    .prepare(
      `create index if not exists idx_chat_messages_user_created
       on chat_messages(user_id, created_at desc)`,
    )
    .run();
  await db
    .prepare(
      `create index if not exists idx_chat_messages_user_created_id
       on chat_messages(user_id, created_at desc, id desc)`,
    )
    .run();
  chatMessagesTableReady = true;
}

function parseChatMetaJson(raw: string | null | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function normalizeChatSource(raw: string | undefined, role?: string): 'text' | 'voice' | 'proactive' {
  if (raw === 'proactive') return 'proactive';
  if (raw === 'voice' || role === 'call') return 'voice';
  return 'text';
}

function broadcastChatEvent(
  c: { env: Env; executionCtx: { waitUntil(promise: Promise<unknown>): void } },
  userId: string,
  event: Record<string, unknown>,
  excludeDeviceId?: string,
): void {
  if (!c.env.TEXT_SESSIONS) return;
  const stub = c.env.TEXT_SESSIONS.get(c.env.TEXT_SESSIONS.idFromName(`user:${userId}`));
  scheduleWaitUntil(
    c,
    stub
      .fetch('https://text-session/chat/broadcast', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          event,
          ...(excludeDeviceId ? { excludeDeviceId } : {}),
        }),
      })
      .catch(() => undefined),
  );
}

app.get('/v1/chat/ws', async (c) => {
  const user = c.get('user');
  if (!c.env.TEXT_SESSIONS) {
    return c.json({ error: 'realtime_unavailable' }, 503);
  }
  if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') {
    return c.json({ error: 'upgrade_required' }, 426);
  }
  warmAmbientFromRequest(c, user.id);
  const deviceId = c.req.query('deviceId') ?? c.req.header('x-eevee-device-id') ?? '';
  const stub = c.env.TEXT_SESSIONS.get(c.env.TEXT_SESSIONS.idFromName(`user:${user.id}`));
  const doUrl = new URL('https://text-session/chat/ws');
  doUrl.searchParams.set('userId', user.id);
  if (deviceId) doUrl.searchParams.set('deviceId', deviceId);
  return stub.fetch(new Request(doUrl.toString(), c.req.raw));
});

async function fetchChatMessagesPage(
  db: D1Database,
  userId: string,
  opts: { limit: number; before?: number; beforeId?: string },
) {
  await ensureChatMessagesTable(db);
  const fetchLimit = opts.limit + 1;
  type Row = {
    id: string;
    role: 'user' | 'assistant' | 'call';
    text: string;
    source: 'text' | 'voice' | 'proactive';
    error: string | null;
    metaJson: string | null;
    at: number;
  };

  let results: Row[] | undefined;
  if (typeof opts.before === 'number' && Number.isFinite(opts.before)) {
    const beforeAt = Math.trunc(opts.before);
    const beforeId = opts.beforeId?.trim() ?? '';
    const query = beforeId
      ? db
          .prepare(
            `select id, role, text, source, error, meta_json as metaJson, created_at as at
             from chat_messages
             where user_id = ? and (created_at < ? or (created_at = ? and id < ?))
             order by created_at desc, id desc
             limit ?`,
          )
          .bind(userId, beforeAt, beforeAt, beforeId, fetchLimit)
      : db
          .prepare(
            `select id, role, text, source, error, meta_json as metaJson, created_at as at
             from chat_messages
             where user_id = ? and created_at < ?
             order by created_at desc, id desc
             limit ?`,
          )
          .bind(userId, beforeAt, fetchLimit);
    const res = await query.all<Row>();
    results = res.results;
  } else {
    const res = await db
      .prepare(
        `select id, role, text, source, error, meta_json as metaJson, created_at as at
         from chat_messages
         where user_id = ?
         order by created_at desc, id desc
         limit ?`,
      )
      .bind(userId, fetchLimit)
      .all<Row>();
    results = res.results;
  }

  const rows = results ?? [];
  const hasMore = rows.length > opts.limit;
  const pageRows = hasMore ? rows.slice(0, opts.limit) : rows;
  // Reverse in JS instead of a nested SQL subquery sort.
  pageRows.reverse();

  return {
    hasMore,
    messages: pageRows.map((row) => {
      const meta = parseChatMetaJson(row.metaJson);
      return {
        id: row.id,
        role: (row.role === 'assistant' ? 'assistant' : row.role === 'call' ? 'call' : 'user') as
          | 'user'
          | 'assistant'
          | 'call',
        text: row.text ?? '',
        source: normalizeChatSource(row.source, row.role),
        ...(row.error ? { error: row.error } : {}),
        ...(meta ? { meta } : {}),
        at: row.at,
      };
    }),
  };
}

app.get('/v1/chat/messages', async (c) => {
  const user = c.get('user');
  const rawLimit = Number(c.req.query('limit') ?? 200);
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 500) : 200;
  const rawBefore = c.req.query('before');
  const before = rawBefore !== undefined && rawBefore !== '' ? Number(rawBefore) : undefined;
  const beforeId = c.req.query('beforeId') ?? undefined;

  try {
    const isLatestPage = !(typeof before === 'number' && Number.isFinite(before));
    const [page, activeTurn] = await Promise.all([
      fetchChatMessagesPage(c.env.DB, user.id, {
        limit,
        ...(!isLatestPage ? { before } : {}),
        ...(beforeId ? { beforeId } : {}),
      }),
      isLatestPage ? fetchActiveChatTurn(c.env, user.id) : Promise.resolve(undefined),
    ]);
    return c.json({
      ...page,
      ...(isLatestPage ? { activeTurn: activeTurn ?? null } : {}),
    });
  } catch {
    return c.json({ messages: [], hasMore: false, activeTurn: null });
  }
});

app.post('/v1/chat/messages', async (c) => {
  const user = c.get('user');
  const body = await readBody<{
    messages?: Array<{
      id?: string;
      role?: string;
      text?: string;
      source?: string;
      error?: string | null;
      meta?: { replyTo?: unknown; links?: unknown; images?: unknown };
      attachments?: unknown;
      at?: number;
    }>;
  }>(c);

  const items = Array.isArray(body.messages) ? body.messages.slice(0, 50) : [];
  if (items.length === 0) {
    return c.json({ ok: true, count: 0, messages: [] });
  }

  const now = Date.now();
  const savedMessages: Array<{
    id: string;
    role: 'user' | 'assistant' | 'call';
    text: string;
    source: 'text' | 'voice' | 'proactive';
    error?: string;
    meta?: Record<string, unknown>;
    at: number;
  }> = [];
  await ensureChatMessagesTable(c.env.DB);
  const stmts = (
    await Promise.all(items.map(async (item, idx) => {
      const id = typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 128) : crypto.randomUUID();
      const role = item.role === 'assistant' ? 'assistant' : item.role === 'call' ? 'call' : 'user';
      const rawText = typeof item.text === 'string' ? item.text.slice(0, 64_000) : '';
      const source = normalizeChatSource(item.source, role);
      const error = typeof item.error === 'string' && item.error.trim() ? item.error.trim().slice(0, 2000) : null;
      const createdAt = typeof item.at === 'number' && Number.isFinite(item.at) ? Math.trunc(item.at) : now + idx;
      // Everything else in meta is written by the server itself.
      const replyTo = role === 'user' || role === 'assistant' ? parseReplyTo(item.meta?.replyTo) : undefined;
      const links = role === 'assistant' ? parseChatLinks(item.meta?.links) : [];
      const linkedImages: StoredChatImage[] =
        role === 'user' ? await resolveUploadedChatImages(c.env.DB, user.id, id, item.meta?.images) : [];
      const inlineImages: StoredChatImage[] =
        role === 'user' && linkedImages.length === 0 ? await saveChatImages(c.env, user.id, id, item.attachments) : [];
      const images: StoredChatImage[] = linkedImages.length > 0 ? linkedImages : inlineImages;
      const text = rawText || (role === 'user' && images.length > 0 ? ATTACHMENT_ONLY_TEXT : '');
      if (!text && !error && links.length === 0 && images.length === 0) return null;
      const meta =
        replyTo || images.length > 0 || links.length > 0
          ? {
              ...(replyTo ? { replyTo } : {}),
              ...(images.length > 0 ? { images } : {}),
              ...(links.length > 0 ? { links } : {}),
            }
          : undefined;
      savedMessages.push({
        id,
        role,
        text,
        source,
        ...(error ? { error } : {}),
        ...(meta ? { meta } : {}),
        at: createdAt,
      });
      return c.env.DB.prepare(
        `insert into chat_messages (id, user_id, role, text, source, error, meta_json, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?)
         on conflict(id) do update set
           text = excluded.text,
           error = excluded.error,
           meta_json = case when json_extract(excluded.meta_json, '$.images') is not null
             or json_extract(excluded.meta_json, '$.links') is not null
             then excluded.meta_json else chat_messages.meta_json end
         where chat_messages.user_id = excluded.user_id`,
      ).bind(id, user.id, role, text, source, error, meta ? JSON.stringify(meta) : null, createdAt);
    }))
  )
    .filter((s): s is NonNullable<typeof s> => s !== null);

  if (stmts.length > 0) {
    await c.env.DB.batch(stmts);
    // A message is saved again once Eevee answered, without its images: broadcast the stored meta so they stay.
    const userMessages = savedMessages.filter((m) => m.role === 'user');
    if (userMessages.length > 0) {
      const { results } = await c.env.DB.prepare(
        `select id, meta_json as metaJson from chat_messages where user_id = ? and id in (${userMessages.map(() => '?').join(', ')})`,
      )
        .bind(user.id, ...userMessages.map((m) => m.id))
        .all<{ id: string; metaJson: string | null }>();
      for (const row of results ?? []) {
        const meta = parseChatMetaJson(row.metaJson);
        const message = userMessages.find((m) => m.id === row.id);
        if (message && meta) message.meta = meta;
      }
    }
    broadcastChatEvent(
      c,
      user.id,
      { type: 'chat.upsert', messages: savedMessages },
      c.req.header('x-eevee-device-id') ?? undefined,
    );
  }
  return c.json({ ok: true, count: stmts.length, messages: savedMessages });
});

app.post('/v1/chat/attachments', async (c) => {
  const user = c.get('user');
  const contentType = (c.req.header('content-type') ?? '').toLowerCase();

  let id: string | undefined;
  let messageId: string | undefined;
  let name: string | undefined;
  let mimeType = '';
  let bytes: Uint8Array | null = null;

  if (contentType.startsWith('image/')) {
    mimeType = contentType.split(';')[0]!.trim();
    id = c.req.query('id') ?? undefined;
    messageId = c.req.query('messageId') ?? undefined;
    name = c.req.query('name') ?? undefined;
    const raw = await c.req.arrayBuffer();
    if (raw.byteLength > MAX_CHAT_IMAGE_BYTES) {
      return c.json({ error: 'payload_too_large', message: 'Image exceeds 10 MB limit.' }, 413);
    }
    bytes = new Uint8Array(raw);
  } else {
    const body = await readBody<{
      id?: string;
      messageId?: string;
      name?: string;
      mimeType?: string;
      dataBase64?: string;
    }>(c);
    id = typeof body.id === 'string' ? body.id : undefined;
    messageId = typeof body.messageId === 'string' ? body.messageId : undefined;
    name = typeof body.name === 'string' ? body.name : undefined;
    mimeType = typeof body.mimeType === 'string' ? body.mimeType : '';
    if (typeof body.dataBase64 === 'string') {
      bytes = decodeBase64ToBytes(body.dataBase64);
    }
  }

  if (!isValidChatImageMimeType(mimeType)) {
    return c.json({ error: 'invalid_request', message: 'Only PNG, JPEG, WebP, GIF, HEIC, or AVIF images are supported.' }, 400);
  }
  if (!bytes || bytes.byteLength === 0) {
    return c.json({ error: 'invalid_request', message: 'Image body is required.' }, 400);
  }
  if (bytes.byteLength > MAX_CHAT_IMAGE_BYTES) {
    return c.json({ error: 'payload_too_large', message: 'Image exceeds 10 MB limit.' }, 413);
  }

  const saved = await saveChatImageBytes(c.env, user.id, {
    ...(id ? { id } : {}),
    ...(messageId ? { messageId } : {}),
    ...(name ? { name } : {}),
    mimeType,
    bytes,
  });
  if (!saved) {
    return c.json({ error: 'invalid_request', message: 'Could not save image attachment.' }, 400);
  }
  return c.json({ attachment: saved }, 201);
});

app.get('/v1/chat/attachments/:id/raw', async (c) => {
  const user = c.get('user');
  const raw = await getChatImageRaw(c.env, user.id, c.req.param('id'));
  if (!raw) return c.json({ error: 'not_found' }, 404);
  const ifNoneMatch = c.req.header('if-none-match');
  if (raw.etag && ifNoneMatch && ifNoneMatch === raw.etag) {
    return new Response(null, {
      status: 304,
      headers: {
        etag: raw.etag,
        'cache-control': 'private, max-age=31536000, immutable',
      },
    });
  }
  const isDownload = c.req.query('download') === '1';
  const safeFilename = (raw.title || 'attachment').replace(/["\r\n\\]/g, '_').slice(0, 120);
  const headers: Record<string, string> = {
    'content-type': raw.mimeType,
    'content-disposition': isDownload ? `attachment; filename="${safeFilename}"` : 'inline',
    'cache-control': 'private, max-age=31536000, immutable',
    'x-content-type-options': 'nosniff',
  };
  if (raw.sizeBytes > 0) headers['content-length'] = String(raw.sizeBytes);
  if (raw.etag) headers.etag = raw.etag;
  const body: BodyInit =
    raw.body instanceof Uint8Array
      ? (raw.body.buffer.slice(raw.body.byteOffset, raw.body.byteOffset + raw.body.byteLength) as ArrayBuffer)
      : raw.body;
  return new Response(body, { status: 200, headers });
});

app.get('/v1/chat/attachments/:id', async (c) => {
  const user = c.get('user');
  const image = await getChatImage(c.env, user.id, c.req.param('id'));
  if (!image) return c.json({ error: 'not_found' }, 404);
  c.header('cache-control', 'private, max-age=31536000, immutable');
  return c.json({
    content: `data:${image.mimeType};base64,${image.dataBase64}`,
    mimeType: image.mimeType,
    ...(typeof image.sizeBytes === 'number' ? { sizeBytes: image.sizeBytes } : {}),
  });
});

app.delete('/v1/chat/messages', async (c) => {
  const user = c.get('user');
  await ensureChatMessagesTable(c.env.DB);
  await c.env.DB.prepare('delete from chat_messages where user_id = ?').bind(user.id).run();
  await deleteChatImages(c.env, user.id);
  broadcastChatEvent(c, user.id, { type: 'chat.clear' }, c.req.header('x-eevee-device-id') ?? undefined);
  return c.json({ ok: true });
});

app.delete('/v1/chat/messages/:id', async (c) => {
  const user = c.get('user');
  const id = c.req.param('id')?.trim();
  if (!id) return c.json({ error: 'invalid_request' }, 400);
  await ensureChatMessagesTable(c.env.DB);
  await c.env.DB.prepare('delete from chat_messages where user_id = ? and id = ?').bind(user.id, id).run();
  await deleteChatImages(c.env, user.id, id);
  broadcastChatEvent(c, user.id, { type: 'chat.delete', id }, c.req.header('x-eevee-device-id') ?? undefined);
  return c.json({ ok: true });
});

// --- Proactive Assistant Watcher (Provider- & MCP-Agnostic, Web Chat Only) ---

app.get('/v1/proactive/status', async (c) => {
  const user = c.get('user');
  if (!c.env.TEXT_SESSIONS) {
    return c.json({ error: 'proactive_unavailable' }, 503);
  }
  const url = new URL('https://text-session/proactive/status');
  url.searchParams.set('userId', user.id);
  return textSessionStub(c.env, user.id).fetch(url.toString());
});

app.post('/v1/proactive/check', async (c) => {
  const user = c.get('user');
  if (!c.env.TEXT_SESSIONS) {
    return c.json({ error: 'proactive_unavailable' }, 503);
  }
  const body = await readBody<{ force?: boolean }>(c).catch(() => ({} as { force?: boolean }));
  return textSessionStub(c.env, user.id).fetch('https://text-session/proactive/check', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId: user.id, force: body.force === true }),
  });
});

app.post('/v1/proactive/alerts/:id/feedback', async (c) => {
  const user = c.get('user');
  if (!c.env.TEXT_SESSIONS) {
    return c.json({ error: 'proactive_unavailable' }, 503);
  }
  const alertId = c.req.param('id')?.trim();
  const body = await readBody<{ status?: string }>(c).catch(() => ({} as { status?: string }));
  const status =
    body.status === 'dismissed' || body.status === 'snoozed' || body.status === 'resolved'
      ? body.status
      : null;
  if (!alertId || !status) {
    return c.json({ error: 'invalid_request', message: 'alertId and valid status are required' }, 400);
  }
  return textSessionStub(c.env, user.id).fetch('https://text-session/proactive/feedback', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId: user.id, alertId, status }),
  });
});

app.get('/v1/proactive/watches', async (c) => {
  const user = c.get('user');
  if (!c.env.TEXT_SESSIONS) {
    return c.json({ error: 'proactive_unavailable' }, 503);
  }
  return textSessionStub(c.env, user.id).fetch('https://text-session/proactive/watches');
});

app.post('/v1/proactive/watches', async (c) => {
  const user = c.get('user');
  if (!c.env.TEXT_SESSIONS) {
    return c.json({ error: 'proactive_unavailable' }, 503);
  }
  const body = await readBody<{
    title?: string;
    details?: string;
    condition?: string | null;
    dueAtIso?: string;
    kind?: string;
    repeatEveryMinutes?: number | null;
    repeatEveryHours?: number | null;
    expiresAtIso?: string | null;
    resolveOnTrigger?: boolean;
    notifyOnExpiry?: boolean;
    sourceRef?: string | null;
  }>(c).catch(() => ({} as Record<string, unknown>));
  return textSessionStub(c.env, user.id).fetch('https://text-session/proactive/watches', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, userId: user.id }),
  });
});

app.delete('/v1/proactive/watches/:id', async (c) => {
  const user = c.get('user');
  if (!c.env.TEXT_SESSIONS) {
    return c.json({ error: 'proactive_unavailable' }, 503);
  }
  const watchId = c.req.param('id')?.trim();
  if (!watchId) return c.json({ error: 'invalid_request' }, 400);
  const url = new URL(`https://text-session/proactive/watches/${encodeURIComponent(watchId)}`);
  url.searchParams.set('userId', user.id);
  return textSessionStub(c.env, user.id).fetch(url.toString(), { method: 'DELETE' });
});

// --- Per-User Cross-Device Memory Engine (D1 + FTS5 + Async Reflection) ---

function memoryFor(env: Env, userId: string): MemoryEngine {
  return new MemoryEngine(env.DB, userId);
}

app.get('/v1/memory', async (c) => {
  const user = c.get('user');
  const engine = memoryFor(c.env, user.id);
  const rawKind = c.req.query('kind');
  const kind = rawKind && isMemoryItemKind(rawKind) ? rawKind : undefined;
  const limit = Number(c.req.query('limit') ?? 60);
  const [profile, items] = await Promise.all([
    engine.getProfile(),
    engine.listActiveItems({ ...(kind ? { kind } : {}), ...(Number.isFinite(limit) ? { limit } : {}) }),
  ]);
  return c.json({ profile, items });
});

app.get('/v1/memory/profile', async (c) => {
  const user = c.get('user');
  return c.json({ profile: await memoryFor(c.env, user.id).getProfile() });
});

app.patch('/v1/memory/profile', async (c) => {
  const user = c.get('user');
  const body = await readBody<{ enabled?: boolean; summary?: string }>(c);
  const profile = await memoryFor(c.env, user.id).updateProfile({
    ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
    ...(typeof body.summary === 'string' ? { summary: body.summary } : {}),
  });
  return c.json({ profile });
});

app.post('/v1/memory/ingest', async (c) => {
  const user = c.get('user');
  const body = await readBody<{
    sessionId?: string;
    deviceId?: string;
    turns?: SessionTranscriptTurn[];
  }>(c);

  const turns = Array.isArray(body.turns) ? body.turns : [];
  if (turns.length < 2) {
    return c.json({ accepted: false, reason: 'transcript_too_short' }, 202);
  }

  // Persist raw voice turns immediately so the very next chat message or follow-up call
  // has instant verbatim awareness without waiting for background LLM consolidation.
  await recordVoiceSessionTurns(
    c.env.DB,
    user.id,
    typeof body.sessionId === 'string' ? body.sessionId : '',
    turns,
  ).catch(() => 0);

  const run = async () => {
    try {
      const [chatgptAccessToken, openaiApiKey, geminiKey] = await Promise.all([
        userChatGptAccessToken(c.env, user.id).catch(() => undefined),
        resolveOpenAiApiKey(c.env, user.id).catch(() => undefined),
        resolveVoiceKey(c.env, user.id).catch(() => undefined),
      ]);
      const engine = new MemoryEngine(c.env.DB, user.id, {
        ...(geminiKey || openaiApiKey
          ? {
              embeddings: {
                ...(geminiKey ? { geminiApiKey: geminiKey } : {}),
                ...(openaiApiKey ? { openaiApiKey } : {}),
              },
            }
          : {}),
      });
      await engine.ingestSession({
        turns,
        channel: 'voice',
        ...(typeof body.deviceId === 'string' && body.deviceId.trim() ? { deviceId: body.deviceId.trim() } : {}),
        ...(chatgptAccessToken ? { chatgptAccessToken } : {}),
        ...(geminiKey && !chatgptAccessToken ? { apiKey: geminiKey } : {}),
        ...(openaiApiKey && !chatgptAccessToken ? { openaiApiKey } : {}),
        ...(c.env.MEMORY_MODEL?.trim() ? { model: c.env.MEMORY_MODEL.trim() } : {}),
      });
    } catch (err) {
      console.error('memory ingest failed', err);
    }
  };

  try {
    c.executionCtx.waitUntil(run());
  } catch {
    // Non-Worker test environment without executionCtx.
    await run();
  }

  return c.json({ accepted: true }, 202);
});

app.post('/v1/memory/save', async (c) => {
  const user = c.get('user');
  const body = await readBody<{ text?: string; kind?: string; salience?: number; ttlDays?: number | null; deviceId?: string }>(c);
  if (typeof body.text !== 'string' || !body.text.trim()) {
    return c.json({ error: 'invalid_request', message: 'text is required' }, 400);
  }
  const [geminiKey, openaiKey] = await Promise.all([
    resolveVoiceKey(c.env, user.id).catch(() => undefined),
    resolveOpenAiApiKey(c.env, user.id).catch(() => undefined),
  ]);
  const engine = new MemoryEngine(c.env.DB, user.id, {
    ...(geminiKey || openaiKey
      ? {
          embeddings: {
            ...(geminiKey ? { geminiApiKey: geminiKey } : {}),
            ...(openaiKey ? { openaiApiKey: openaiKey } : {}),
          },
        }
      : {}),
  });
  const item = await engine.saveItem({
    text: body.text,
    kind: normalizeMemoryKind(body.kind),
    ...(typeof body.salience === 'number' ? { salience: body.salience } : {}),
    ...(body.ttlDays === null || typeof body.ttlDays === 'number' ? { ttlDays: body.ttlDays } : {}),
    source: 'user_edit',
    sourceDeviceId: typeof body.deviceId === 'string' ? body.deviceId : null,
  });
  return c.json({ item, record: item }, 201);
});

app.post('/v1/memory/search', async (c) => {
  const user = c.get('user');
  const body = await readBody<{ query?: string; kind?: string; limit?: number }>(c);
  if (typeof body.query !== 'string') {
    return c.json({ error: 'invalid_request', message: 'query is required' }, 400);
  }
  const [geminiKey, openaiKey] = await Promise.all([
    resolveVoiceKey(c.env, user.id).catch(() => undefined),
    resolveOpenAiApiKey(c.env, user.id).catch(() => undefined),
  ]);
  const engine = new MemoryEngine(c.env.DB, user.id, {
    ...(geminiKey || openaiKey
      ? {
          embeddings: {
            ...(geminiKey ? { geminiApiKey: geminiKey } : {}),
            ...(openaiKey ? { openaiApiKey: openaiKey } : {}),
          },
        }
      : {}),
  });
  const hits = await engine.searchItems({
    text: body.query,
    ...(typeof body.kind === 'string' ? { kind: normalizeMemoryKind(body.kind) } : {}),
    ...(body.limit !== undefined ? { limit: body.limit } : {}),
  });
  return c.json({ hits: hits.map((h) => ({ ...h.item, score: Number(h.score.toFixed(3)) })) });
});

app.post('/v1/memory/context', async (c) => {
  const user = c.get('user');
  const body = await readBody<{ limit?: number; query?: string }>(c);
  const [geminiKey, openaiKey] = await Promise.all([
    resolveVoiceKey(c.env, user.id).catch(() => undefined),
    resolveOpenAiApiKey(c.env, user.id).catch(() => undefined),
  ]);
  const engine = new MemoryEngine(c.env.DB, user.id, {
    ...(geminiKey || openaiKey
      ? {
          embeddings: {
            ...(geminiKey ? { geminiApiKey: geminiKey } : {}),
            ...(openaiKey ? { openaiApiKey: openaiKey } : {}),
          },
        }
      : {}),
  });
  const context = await engine.buildSessionMemoryContext({
    ...(typeof body.limit === 'number' ? { maxRecentItems: body.limit } : {}),
    ...(typeof body.query === 'string' && body.query.trim() ? { queryText: body.query.trim() } : {}),
  });
  return c.json({ inputMode: 'silent', context });
});

app.delete('/v1/memory/:id', async (c) => {
  const user = c.get('user');
  const deleted = await memoryFor(c.env, user.id).deleteItem(c.req.param('id'));
  return c.json({ ok: true, deleted });
});

// --- Confirmations & Idempotency (Durable Object) ---

function gateStub(env: Env, userId: string): DurableObjectStub {
  return env.CONFIRMATIONS.get(env.CONFIRMATIONS.idFromName(`user:${userId}`));
}

const callGate = (env: Env, userId: string, op: unknown) =>
  gateStub(env, userId).fetch('https://confirmation-gate/op', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(op),
  });

app.post('/v1/confirmations', async (c) => {
  const body = await c.req.json<NewConfirmationRequest>().catch(() => ({} as NewConfirmationRequest));
  if (typeof body.summary !== 'string' || typeof body.idempotencyKey !== 'string') {
    return c.json({ error: 'invalid_request', message: 'summary and idempotencyKey are required' }, 400);
  }
  return callGate(c.env, c.get('user').id, { op: 'prompt', input: body });
});

app.get('/v1/confirmations', (c) => callGate(c.env, c.get('user').id, { op: 'listPending' }));
app.get('/v1/confirmations/:id', (c) => callGate(c.env, c.get('user').id, { op: 'get', id: c.req.param('id') }));
app.post('/v1/confirmations/:id/consume', (c) => callGate(c.env, c.get('user').id, { op: 'consume', id: c.req.param('id') }));
app.post('/v1/confirmations/:id/fail', async (c) => {
  const body = await readBody<{ reason: string }>(c);
  return callGate(c.env, c.get('user').id, {
    op: 'fail',
    id: c.req.param('id'),
    reason: body.reason ?? 'The approved action did not finish.',
  });
});
app.post('/v1/confirmations/:id/decision', async (c) => {
  const body = await readBody<{ decision: 'approved' | 'denied'; channel: ConfirmationDecision['channel']; spokenPhrase: string }>(c);
  if (body.decision !== 'approved' && body.decision !== 'denied') {
    return c.json({ error: 'invalid_request', message: 'decision must be "approved" or "denied"' }, 400);
  }
  const decision: ConfirmationDecision = {
    confirmationId: c.req.param('id'),
    status: body.decision,
    decidedAt: new Date().toISOString(),
    channel: body.channel ?? 'notification',
    ...(body.spokenPhrase ? { spokenPhrase: body.spokenPhrase } : {}),
  };
  return callGate(c.env, c.get('user').id, { op: 'decide', decision });
});

app.post('/v1/idempotency/claim', async (c) => {
  const body = await readBody<{ key: string; toolName: string }>(c);
  if (typeof body.key !== 'string') return c.json({ error: 'invalid_request', message: 'key is required' }, 400);
  return callGate(c.env, c.get('user').id, { op: 'idemClaim', key: body.key, toolName: body.toolName ?? 'unknown' });
});

app.post('/v1/idempotency/complete', async (c) => {
  const body = await readBody<{ key: string; result: unknown }>(c);
  if (typeof body.key !== 'string') return c.json({ error: 'invalid_request', message: 'key is required' }, 400);
  return callGate(c.env, c.get('user').id, { op: 'idemComplete', key: body.key, result: body.result ?? null });
});

// --- Per-User TextSession DO helper (Chat WS sync + Proactive scheduler) ---

function textSessionStub(env: Env, userId: string): DurableObjectStub {
  return env.TEXT_SESSIONS.get(env.TEXT_SESSIONS.idFromName(`user:${userId}`));
}

// --- Shared World Awareness Pulse (global ingest + inverted-index fan-out) ---

async function deliverWorldPushToTextSession(
  env: Env,
  payload: DeliverWorldPushPayload,
): Promise<{ ok: boolean; alertId?: string | null }> {
  const res = await textSessionStub(env, payload.userId).fetch('https://text-session/proactive/deliver-world', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) return { ok: false };
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; alertId?: string };
  return { ok: data.ok !== false, alertId: data.alertId ?? null };
}

async function runScheduledWorldPulse(
  env: Env,
  opts: { forceAllFeeds?: boolean } = {},
) {
  return runWorldPulseCycle({
    db: env.DB,
    modelConfig: {
      ...(env.OPENAI_API_KEY?.trim() ? { openaiApiKey: env.OPENAI_API_KEY.trim() } : {}),
      ...(env.GEMINI_API_KEY?.trim() ? { geminiApiKey: env.GEMINI_API_KEY.trim() } : {}),
      ...(env.EXA_API_KEY?.trim() ? { exaApiKey: env.EXA_API_KEY.trim() } : {}),
    },
    deliverPush: (payload) => deliverWorldPushToTextSession(env, payload),
    ...(opts.forceAllFeeds ? { forceAllFeeds: true } : {}),
  });
}

app.post('/v1/world/poll', async (c) => {
  const cronSecret = c.env.BILLING_CRON_SECRET?.trim();
  const providedSecret = c.req.header('x-billing-cron-secret')?.trim();
  const hasCronAuth = Boolean(cronSecret && providedSecret && providedSecret === cronSecret);
  if (!hasCronAuth) {
    const session = await checkSession(c.req.raw, c.env);
    if (!session.ok) {
      return c.json({ error: 'unauthorized', message: 'Sign in or provide valid cron secret.' }, 401);
    }
  }
  const body = await readBody<{ forceAllFeeds?: boolean }>(c);
  const summary = await runScheduledWorldPulse(c.env, {
    forceAllFeeds: body.forceAllFeeds === true,
  });
  return c.json(summary);
});

app.get('/v1/world/status', async (c) => {
  const user = c.get('user');
  await syncUserWorldStakes(c.env.DB, user.id, { force: c.req.query('sync') === '1' }).catch(() => {});
  const [stakes, deliveries] = await Promise.all([
    listUserWorldStakes(c.env.DB, user.id, { includeMuted: true }),
    listRecentUserWorldDeliveries(c.env.DB, user.id, 20),
  ]);
  return c.json({ ok: true, stakes, deliveries });
});

// --- Per-User Eevee Email Handles (<handle>@eevee.work) & Inbound Email Worker ---

app.get('/v1/email/handle', async (c) => {
  const user = c.get('user');
  const emailHandle = await ensureUserEmailHandle(c.env.DB, user);
  return c.json({ emailHandle });
});

app.patch('/v1/email/handle', async (c) => {
  const user = c.get('user');
  const body = await readBody<{ handle?: unknown }>(c);
  if (typeof body.handle !== 'string') {
    return c.json({ error: 'invalid_handle', message: 'Enter a handle.' }, 400);
  }
  const res = await setUserEmailHandle(c.env.DB, user.id, body.handle);
  if (!res.ok) {
    return c.json({ error: res.code, message: res.message }, res.status);
  }
  return c.json({ emailHandle: res.emailHandle });
});

app.get('/v1/email/inbound', async (c) => {
  const user = c.get('user');
  const emails = await listRecentInboundEmails(c.env.DB, user.id, { limit: 20 });
  return c.json({ emails });
});

async function deliverInboundEmailToTextSession(
  env: Env,
  payload: DeliverInboundEmailPushPayload,
): Promise<{ ok: boolean; alertId?: string | null }> {
  const res = await textSessionStub(env, payload.userId).fetch('https://text-session/proactive/deliver-world', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      userId: payload.userId,
      eventId: payload.emailId,
      clusterKey: `email:${payload.emailId}`,
      category: payload.category,
      urgency: payload.urgency,
      title: payload.title,
      text: payload.text,
      ...(payload.images && payload.images.length > 0 ? { images: payload.images } : {}),
      ...(payload.files && payload.files.length > 0 ? { files: payload.files } : {}),
    }),
  });
  if (!res.ok) return { ok: false };
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; alertId?: string };
  return { ok: data.ok !== false, alertId: data.alertId ?? null };
}

async function createAutoWatchOnTextSession(
  env: Env,
  userId: string,
  watch: { title: string; details: string; dueAtIso: string; kind: string },
): Promise<boolean> {
  const res = await textSessionStub(env, userId).fetch('https://text-session/proactive/watches', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      userId,
      title: watch.title,
      details: watch.details,
      dueAtIso: watch.dueAtIso,
      kind: watch.kind,
    }),
  });
  return res.ok;
}

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      runScheduledWorldPulse(env).catch((err) => {
        console.error('world_pulse_scheduled_failed', err instanceof Error ? err.message : String(err));
      }),
    );
  },
  async email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
    const raw = await new Response(message.raw).text();
    const res = await handleInboundEmail({
      db: env.DB,
      ...(env.ARTIFACTS ? { artifacts: env.ARTIFACTS } : {}),
      raw,
      envelopeFrom: message.from,
      envelopeTo: message.to,
      modelConfig: {
        ...(env.OPENAI_API_KEY?.trim() ? { openaiApiKey: env.OPENAI_API_KEY.trim() } : {}),
        ...(env.GEMINI_API_KEY?.trim() ? { geminiApiKey: env.GEMINI_API_KEY.trim() } : {}),
        ...(env.EXA_API_KEY?.trim() ? { exaApiKey: env.EXA_API_KEY.trim() } : {}),
      },
      deliverWorldPush: (payload) => deliverWorldPushToTextSession(env, payload),
      deliverUserEmailAlert: (payload) => deliverInboundEmailToTextSession(env, payload),
      createUserWatch: (userId, watch) => createAutoWatchOnTextSession(env, userId, watch),
    });
    if (!res.ok && res.action === 'rejected') {
      message.setReject(`Unknown recipient: ${message.to}`);
    }
    void ctx;
  },
};
