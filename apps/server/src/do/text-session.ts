/**
 * Persistent per-user TextSession Durable Object (SQLite-backed).
 *
 * Owns per-user realtime Web/Desktop chat WebSocket sync (`/chat/ws`, `/chat/broadcast`)
 * and Eevee's proactive scheduler, watches, check-ins, timers, and ambient pulses
 * (`/proactive/*` + DO alarm loop).
 */

import { DurableObject } from 'cloudflare:workers';
import { EEVEE_PLAN, cleanTaskTitle, type ActiveChatTurn, type UserLocation } from '@eevee/shared';
import { checkHostedEntitlement, maybeScheduleBulkFlush, recordUsageEvent } from '../billing/store.js';
import {
  DURABLE_TURN_STALE_MS,
  MAX_DURABLE_TURN_ATTEMPTS,
  durableTurnRetryDelayMs,
  executeDurableChatTurn,
} from '../chat/durable-turn.js';
import { buildAmbientContextStrings, fetchFastWeather, loadUserLocation } from '../context/ambient.js';
import { ensureD1Columns } from '../db-schema.js';
import type { Env } from '../env.js';
import { callCloudMcpTool, listConnectedMcpSources } from '../mcp/store.js';
import { formatOpenLoopsForPulse } from '../memory/chat-consolidation.js';
import { MemoryEngine } from '../memory/engine.js';
import { executeMemoryTool, isMemoryToolName, MEMORY_LIVE_TOOLS } from '../memory/tools.js';
import {
  computeNextCheckDelayMs,
  deliverDueDirectReminders,
  detectAmbientPulseWindow,
  isPhysicalEventLocation,
  isZeroLlmReminder,
  runProactiveCheck,
  type ConnectedMcpSource,
  type LeaveNowEvent,
  type LeaveNowTravelEstimate,
} from '../proactive/engine.js';
import { isReadOnlyCandidate } from '../proactive/mcp-generic.js';
import { resolveProactiveModelAdapter } from '../proactive/model.js';
import { DurableObjectProactiveStorage } from '../proactive/sql-storage.js';
import { buildWatchRecordFromInput } from '../proactive/tools.js';
import type { ProactiveAlertStatus, ProactiveDeliveryPayload, ProactiveRunSummary } from '../proactive/types.js';
import { sendPush } from '../push/apns.js';
import { executeGetTravelTime } from '../reflex/places.js';
import { normalizeAccountSettings, parseSettingsJson } from '../settings.js';
import { syncUserWorldStakes } from '../world/stakes.js';
import {
  formatWorldEventsForPulse,
  listPendingPulseWorldEvents,
  markPulseWorldEventsConsumed,
  recordWorldDeliveryFeedback,
} from '../world/store.js';

type SessionRow = {
  [key: string]: SqlStorageValue;
  userId: string;
  proactiveNextCheckAt: number | null;
  lastProactiveCheckAt: number | null;
};

type ChatTurnRow = {
  [key: string]: SqlStorageValue;
  id: string;
  userId: string;
  userMessageId: string;
  replyId: string;
  status: string;
  mode: string;
  timeZone: string | null;
  locationJson: string | null;
  serverOrigin: string | null;
  desktopContextJson: string | null;
  deviceId: string | null;
  attempts: number;
  nextRetryAt: number | null;
  lastError: string | null;
  createdAt: number;
  startedAt: number | null;
  updatedAt: number;
  finishedAt: number | null;
};

interface EnqueueChatTurnRequest {
  userId: string;
  userMessageId: string;
  replyId?: string;
  mode?: 'auto' | 'fast' | 'deep';
  timeZone?: string;
  location?: UserLocation | null;
  serverOrigin?: string;
  desktopContext?: unknown;
  deviceId?: string;
}

interface SessionStatePatch {
  proactiveNextCheckAt?: number | null;
  lastProactiveCheckAt?: number | null;
}

const CHAT_TURN_RETENTION_MS = 7 * 24 * 60 * 60_000;

export class TextSession extends DurableObject<Env> {
  private initialized = false;
  private proactiveCheckInFlight = false;
  private chatDrainInFlight = false;
  private proactiveStorage: DurableObjectProactiveStorage | null = null;
  private warmRoute: { model: string; thinkingLevel: 'minimal' | 'low' | 'medium' | 'high'; at: number } | null = null;

  private getProactiveStorage(): DurableObjectProactiveStorage {
    if (!this.proactiveStorage) {
      this.proactiveStorage = new DurableObjectProactiveStorage(this.ctx.storage.sql);
    }
    this.proactiveStorage.ensureSchema();
    return this.proactiveStorage;
  }

  private ensureSchema(): void {
    if (this.initialized) return;
    this.ctx.storage.sql.exec(`
      create table if not exists session_state (
        id integer primary key check (id = 1),
        user_id text not null,
        proactive_next_check_at integer,
        last_proactive_check_at integer
      );
      create table if not exists chat_turns (
        id text primary key,
        user_id text not null,
        user_message_id text not null unique,
        reply_id text not null,
        status text not null,
        mode text not null default 'auto',
        time_zone text,
        location_json text,
        server_origin text,
        desktop_context_json text,
        device_id text,
        attempts integer not null default 0,
        next_retry_at integer,
        last_error text,
        created_at integer not null,
        started_at integer,
        updated_at integer not null,
        finished_at integer
      );
      create index if not exists idx_chat_turns_status_created
        on chat_turns(status, created_at asc);
    `);
    try {
      this.ctx.storage.sql.exec('alter table session_state add column proactive_next_check_at integer');
    } catch {
      // Column already exists on fresh or migrated DOs.
    }
    try {
      this.ctx.storage.sql.exec('alter table session_state add column last_proactive_check_at integer');
    } catch {
      // Column already exists on fresh or migrated DOs.
    }
    this.getProactiveStorage();
    this.initialized = true;
  }

  private getState(): SessionRow | null {
    return (
      this.ctx.storage.sql
        .exec<SessionRow>(
          `select user_id as userId,
                  proactive_next_check_at as proactiveNextCheckAt,
                  last_proactive_check_at as lastProactiveCheckAt
           from session_state where id = 1`,
        )
        .toArray()[0] ?? null
    );
  }

  private upsertState(userId: string, patch: SessionStatePatch): SessionRow {
    const existing = this.getState();
    const next: SessionRow = {
      userId,
      proactiveNextCheckAt:
        patch.proactiveNextCheckAt !== undefined
          ? patch.proactiveNextCheckAt
          : (existing?.proactiveNextCheckAt ?? null),
      lastProactiveCheckAt:
        patch.lastProactiveCheckAt !== undefined
          ? patch.lastProactiveCheckAt
          : (existing?.lastProactiveCheckAt ?? null),
    };
    this.ctx.storage.sql.exec(
      `insert into session_state (id, user_id, proactive_next_check_at, last_proactive_check_at)
       values (1, ?, ?, ?)
       on conflict(id) do update set
         user_id = excluded.user_id,
         proactive_next_check_at = excluded.proactive_next_check_at,
         last_proactive_check_at = excluded.last_proactive_check_at`,
      next.userId,
      next.proactiveNextCheckAt,
      next.lastProactiveCheckAt,
    );
    return next;
  }

  private getEarliestChatTurnAlarmAt(now: number): number | null {
    const queued = this.ctx.storage.sql
      .exec<{ nextAt: number | null }>(
        `select min(coalesce(next_retry_at, created_at)) as nextAt
         from chat_turns
         where status = 'queued'`,
      )
      .toArray()[0]?.nextAt;
    const running = this.ctx.storage.sql
      .exec<{ staleAt: number | null }>(
        `select min(coalesce(started_at, updated_at) + ?) as staleAt
         from chat_turns
         where status = 'running'`,
        DURABLE_TURN_STALE_MS,
      )
      .toArray()[0]?.staleAt;

    const candidates = [queued, running].filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    if (candidates.length === 0) return null;
    return Math.max(now + 250, Math.min(...candidates));
  }

  private async scheduleNextAlarm(st: SessionRow | null): Promise<void> {
    const now = Date.now();
    const candidates: number[] = [];
    if (st && st.proactiveNextCheckAt !== null) {
      candidates.push(Math.max(now + 250, st.proactiveNextCheckAt));
    }
    const turnAt = this.getEarliestChatTurnAlarmAt(now);
    if (turnAt !== null) {
      candidates.push(turnAt);
    }
    if (candidates.length === 0) return;
    await this.ctx.storage.setAlarm(Math.min(...candidates));
  }

  private getActiveChatTurn(): ActiveChatTurn | null {
    const row = this.ctx.storage.sql
      .exec<{
        userMessageId: string;
        replyId: string;
        status: string;
        startedAt: number | null;
        createdAt: number;
      }>(
        `select user_message_id as userMessageId,
                reply_id as replyId,
                status,
                started_at as startedAt,
                created_at as createdAt
         from chat_turns
         where status in ('queued', 'running')
         order by created_at desc
         limit 1`,
      )
      .toArray()[0];
    if (!row) return null;
    return {
      messageId: row.userMessageId,
      replyId: row.replyId,
      status: row.status === 'running' ? 'running' : 'queued',
      startedAt: row.startedAt ?? row.createdAt,
    };
  }

  private hasConnectedIosSocket(): boolean {
    for (const ws of this.getChatClientWebSockets()) {
      try {
        const att = ws.deserializeAttachment() as { deviceId?: string } | null;
        if (att?.deviceId && att.deviceId.startsWith('ios-')) return true;
      } catch {
        // Ignore unreadable socket metadata.
      }
    }
    return false;
  }

  private async handleEnqueueChatTurn(
    input: EnqueueChatTurnRequest,
  ): Promise<{ id: string; userMessageId: string; replyId: string; status: string }> {
    const userMessageId = input.userMessageId.trim();
    const existing = this.ctx.storage.sql
      .exec<{ id: string; userMessageId: string; replyId: string; status: string }>(
        `select id, user_message_id as userMessageId, reply_id as replyId, status
         from chat_turns
         where user_message_id = ?
         limit 1`,
        userMessageId,
      )
      .toArray()[0];

    if (existing) {
      if (existing.status === 'queued' && !this.chatDrainInFlight) {
        this.ctx.waitUntil(this.drainChatTurns());
      }
      return existing;
    }

    const now = Date.now();
    const id = crypto.randomUUID();
    const replyId = input.replyId?.trim() || crypto.randomUUID();
    const mode = input.mode === 'deep' ? 'deep' : input.mode === 'fast' ? 'fast' : 'auto';
    this.ctx.storage.sql.exec(
      `insert into chat_turns (
        id, user_id, user_message_id, reply_id, status, mode,
        time_zone, location_json, server_origin, desktop_context_json,
        device_id, attempts, next_retry_at, last_error,
        created_at, started_at, updated_at, finished_at
      ) values (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, 0, null, null, ?, null, ?, null)`,
      id,
      input.userId,
      userMessageId,
      replyId,
      mode,
      input.timeZone ?? null,
      input.location ? JSON.stringify(input.location) : null,
      input.serverOrigin ?? null,
      input.desktopContext ? JSON.stringify(input.desktopContext) : null,
      input.deviceId ?? null,
      now,
      now,
    );

    if (!this.getState()) {
      this.upsertState(input.userId, {});
    }
    await this.scheduleNextAlarm(this.getState());
    if (!this.chatDrainInFlight) {
      this.ctx.waitUntil(this.drainChatTurns());
    }
    return { id, userMessageId, replyId, status: 'queued' };
  }

  private async drainChatTurns(): Promise<void> {
    if (this.chatDrainInFlight) return;
    this.chatDrainInFlight = true;
    try {
      while (true) {
        const now = Date.now();
        // Recover any turn orphaned by a Durable Object eviction mid-execution.
        this.ctx.storage.sql.exec(
          `update chat_turns
           set status = 'queued', next_retry_at = null, updated_at = ?
           where status = 'running' and coalesce(started_at, updated_at) < ?`,
          now,
          now - DURABLE_TURN_STALE_MS,
        );

        const ready = this.ctx.storage.sql
          .exec<ChatTurnRow>(
            `select id,
                    user_id as userId,
                    user_message_id as userMessageId,
                    reply_id as replyId,
                    status,
                    mode,
                    time_zone as timeZone,
                    location_json as locationJson,
                    server_origin as serverOrigin,
                    desktop_context_json as desktopContextJson,
                    device_id as deviceId,
                    attempts,
                    next_retry_at as nextRetryAt,
                    last_error as lastError,
                    created_at as createdAt,
                    started_at as startedAt,
                    updated_at as updatedAt,
                    finished_at as finishedAt
             from chat_turns
             where status = 'queued' and (next_retry_at is null or next_retry_at <= ?)
             order by created_at asc
             limit 10`,
            now,
          )
          .toArray();

        if (ready.length === 0) break;

        // Coalesce burst messages (sent back-to-back while a previous turn ran) into one reply.
        const primary = ready[ready.length - 1]!;
        const batchIds = ready.map((r) => r.id);
        const placeholders = batchIds.map(() => '?').join(', ');
        const nextAttempts = primary.attempts + 1;

        this.ctx.storage.sql.exec(
          `update chat_turns
           set status = 'running', attempts = attempts + 1, started_at = ?, updated_at = ?, next_retry_at = null
           where id in (${placeholders})`,
          now,
          now,
          ...batchIds,
        );
        await this.scheduleNextAlarm(this.getState());

        this.broadcastToChatClients({
          type: 'chat.turn',
          status: 'opened',
          messageId: primary.userMessageId,
          replyId: primary.replyId,
          ts: now,
        });

        let location: UserLocation | null | undefined;
        if (primary.locationJson) {
          try {
            location = JSON.parse(primary.locationJson) as UserLocation;
          } catch {
            location = undefined;
          }
        }
        let desktopContext: unknown;
        if (primary.desktopContextJson) {
          try {
            desktopContext = JSON.parse(primary.desktopContextJson);
          } catch {
            desktopContext = undefined;
          }
        }

        const earlyBroadcastIds = new Set<string>();
        const proactiveStorage = this.getProactiveStorage();
        const outcome = await executeDurableChatTurn({
          env: this.env,
          userId: primary.userId,
          userMessageId: primary.userMessageId,
          replyId: primary.replyId,
          mode: primary.mode === 'deep' ? 'deep' : primary.mode === 'fast' ? 'fast' : 'auto',
          ...(primary.timeZone ? { timeZone: primary.timeZone } : {}),
          ...(location ? { location } : {}),
          ...(primary.serverOrigin ? { serverOrigin: primary.serverOrigin } : {}),
          ...(desktopContext ? { desktopContext } : {}),
          waitUntil: (p) => this.ctx.waitUntil(p),
          proactiveContext: {
            watches: proactiveStorage.listActiveWatches(now),
            recentAlerts: proactiveStorage.listRecentAlerts(now - 24 * 60 * 60_000, 8),
            ...(this.warmRoute ? { warmRoute: this.warmRoute } : {}),
          },
          onWarmRoute: (route) => {
            if (!this.warmRoute || route.at >= this.warmRoute.at) {
              this.warmRoute = route;
            }
          },
          onTypingChange: (active) => {
            this.broadcastToChatClients({
              type: 'chat.turn',
              status: 'typing',
              messageId: primary.userMessageId,
              replyId: primary.replyId,
              active,
              ts: Date.now(),
            });
          },
          onMessageSent: (message) => {
            earlyBroadcastIds.add(message.id);
            this.broadcastToChatClients({
              type: 'chat.upsert',
              messages: [message],
            });
          },
        });

        const doneAt = Date.now();
        if (outcome.ok) {
          this.ctx.storage.sql.exec(
            `update chat_turns
             set status = 'completed', finished_at = ?, updated_at = ?, last_error = null
             where id in (${placeholders})`,
            doneAt,
            doneAt,
            ...batchIds,
          );
          const persistedMessages =
            outcome.assistantMessages ?? (outcome.assistantMessage ? [outcome.assistantMessage] : []);
          const remainingMessages = persistedMessages.filter(
            (m) => !earlyBroadcastIds.has(m.id) || Boolean(m.meta?.links?.length),
          );
          if (remainingMessages.length > 0) {
            this.broadcastToChatClients({
              type: 'chat.upsert',
              messages: remainingMessages,
            });
          }
          this.broadcastToChatClients({
            type: 'chat.turn',
            status: 'completed',
            messageId: primary.userMessageId,
            replyId: primary.replyId,
            ...(outcome.startedTasks.length > 0 ? { startedTasks: outcome.startedTasks } : {}),
            ...(outcome.inputRequests.length > 0 ? { inputRequests: outcome.inputRequests } : {}),
            ...(outcome.mcpRequests.length > 0 ? { mcpRequests: outcome.mcpRequests } : {}),
            ...(outcome.clientActions.length > 0 ? { clientActions: outcome.clientActions } : {}),
            ...(primary.deviceId ? { targetDeviceId: primary.deviceId } : {}),
            ts: doneAt,
          });
          if (outcome.startedTasks.length > 0) {
            this.broadcastToChatClients({
              type: 'task.updated',
              taskId: outcome.startedTasks[0]!.taskId,
              status: outcome.startedTasks[0]!.status,
            });
          }
          if (outcome.pushText && !this.hasConnectedIosSocket()) {
            this.ctx.waitUntil(
              sendPush(this.env, primary.userId, { text: outcome.pushText, urgency: 'timely' }),
            );
          }
          // Prune finished rows older than 7 days so DO SQLite stays tiny.
          this.ctx.storage.sql.exec(
            `delete from chat_turns where status in ('completed', 'failed') and updated_at < ?`,
            doneAt - CHAT_TURN_RETENTION_MS,
          );
        } else if (outcome.retryable && nextAttempts < MAX_DURABLE_TURN_ATTEMPTS) {
          const delayMs = durableTurnRetryDelayMs(nextAttempts);
          const nextRetryAt = doneAt + delayMs;
          this.ctx.storage.sql.exec(
            `update chat_turns
             set status = 'queued', next_retry_at = ?, last_error = ?, updated_at = ?
             where id in (${placeholders})`,
            nextRetryAt,
            outcome.error.slice(0, 1000),
            doneAt,
            ...batchIds,
          );
          await this.scheduleNextAlarm(this.getState());
          // Short backoff retries inline while DO stays warm; alarm covers eviction.
          if (delayMs <= 4_000) {
            await new Promise((resolve) => setTimeout(resolve, delayMs));
            continue;
          }
          break;
        } else {
          this.ctx.storage.sql.exec(
            `update chat_turns
             set status = 'failed', finished_at = ?, updated_at = ?, last_error = ?
             where id in (${placeholders})`,
            doneAt,
            doneAt,
            outcome.error.slice(0, 1000),
            ...batchIds,
          );
          this.broadcastToChatClients({
            type: 'chat.turn',
            status: 'failed',
            messageId: primary.userMessageId,
            replyId: primary.replyId,
            ts: doneAt,
          });
        }
      }
    } finally {
      this.chatDrainInFlight = false;
      await this.scheduleNextAlarm(this.getState()).catch(() => {});
    }
  }

  async fetch(request: Request): Promise<Response> {
    this.ensureSchema();
    const url = new URL(request.url);
    try {
      if (request.method === 'GET' && url.pathname === '/chat/ws') {
        const userId = url.searchParams.get('userId') ?? '';
        const deviceId = url.searchParams.get('deviceId') ?? '';
        return this.handleChatClientWebSocket(request, userId, deviceId);
      }
      if (request.method === 'POST' && url.pathname === '/chat/broadcast') {
        const body = (await request.json()) as {
          event: Record<string, unknown>;
          excludeDeviceId?: string;
        };
        const delivered = this.broadcastToChatClients(body.event, body.excludeDeviceId);
        return Response.json({ ok: true, delivered });
      }
      if (request.method === 'POST' && url.pathname === '/chat/enqueue') {
        const body = (await request.json()) as EnqueueChatTurnRequest;
        if (!body.userId || !body.userMessageId) {
          return Response.json({ error: 'invalid_request' }, { status: 400 });
        }
        const turn = await this.handleEnqueueChatTurn(body);
        return Response.json({ ok: true, turn });
      }
      if (request.method === 'GET' && url.pathname === '/chat/active-turn') {
        return Response.json({ activeTurn: this.getActiveChatTurn() });
      }
      if (request.method === 'POST' && url.pathname === '/proactive/schedule') {
        const body = (await request.json()) as { userId: string };
        return Response.json(await this.handleProactiveSchedule(body.userId));
      }
      if (request.method === 'GET' && url.pathname === '/proactive/status') {
        const userId = url.searchParams.get('userId') ?? '';
        return Response.json(await this.handleProactiveStatus(userId));
      }
      if (request.method === 'POST' && url.pathname === '/proactive/check') {
        const body = (await request.json()) as { userId: string; force?: boolean };
        return Response.json(await this.handleProactiveCheck(body.userId, Boolean(body.force)));
      }
      if (request.method === 'POST' && url.pathname === '/proactive/feedback') {
        const body = (await request.json()) as {
          userId: string;
          alertId: string;
          status: ProactiveAlertStatus;
        };
        return Response.json(await this.handleProactiveFeedback(body));
      }
      if (request.method === 'GET' && url.pathname === '/proactive/context') {
        const storage = this.getProactiveStorage();
        const now = Date.now();
        return Response.json({
          watches: storage.listActiveWatches(now),
          recentAlerts: storage.listRecentAlerts(now - 24 * 60 * 60_000, 8),
          ...(this.warmRoute ? { warmRoute: this.warmRoute } : {}),
        });
      }
      if (request.method === 'POST' && url.pathname === '/chat/warm-route') {
        const body = (await request.json()) as { model?: unknown; thinkingLevel?: unknown; at?: unknown };
        const model = typeof body.model === 'string' ? body.model.trim() : '';
        const thinkingLevel = body.thinkingLevel;
        const at = typeof body.at === 'number' && Number.isFinite(body.at) ? body.at : Date.now();
        if (model && (thinkingLevel === 'low' || thinkingLevel === 'medium' || thinkingLevel === 'high')) {
          if (!this.warmRoute || at >= this.warmRoute.at) {
            this.warmRoute = { model, thinkingLevel, at };
          }
        }
        return Response.json({ ok: true });
      }
      if (request.method === 'GET' && url.pathname === '/proactive/watches') {
        const storage = this.getProactiveStorage();
        return Response.json({ watches: storage.listActiveWatches(Date.now()) });
      }
      if (request.method === 'POST' && url.pathname === '/proactive/watches') {
        const body = (await request.json()) as {
          userId: string;
          title: string;
          details: string;
          condition?: string | null;
          dueAtIso: string;
          inMinutes?: number;
          inSeconds?: number;
          kind?: string;
          repeatEveryMinutes?: number | null;
          repeatEveryHours?: number | null;
          expiresAtIso?: string | null;
          resolveOnTrigger?: boolean;
          notifyOnExpiry?: boolean;
          sourceRef?: string | null;
        };
        return Response.json(await this.handleProactiveCreateWatch(body));
      }
      if (request.method === 'DELETE' && url.pathname.startsWith('/proactive/watches/')) {
        const userId = url.searchParams.get('userId') ?? '';
        const watchId = decodeURIComponent(url.pathname.slice('/proactive/watches/'.length));
        return Response.json(await this.handleProactiveDeleteWatch(userId, watchId));
      }
      if (request.method === 'POST' && url.pathname === '/proactive/deliver-world') {
        const body = (await request.json().catch(() => ({}))) as {
          userId?: string;
          eventId?: string;
          clusterKey?: string;
          category?: string;
          urgency?: 'critical' | 'timely' | 'fyi';
          title?: string;
          text?: string;
          sourceUrl?: string;
          images?: ProactiveDeliveryPayload['images'];
          files?: ProactiveDeliveryPayload['files'];
        };
        if (!body.userId || !body.text?.trim()) {
          return Response.json({ ok: false, error: 'missing_fields' }, { status: 400 });
        }
        const now = Date.now();
        const storage = this.getProactiveStorage();
        const fingerprint = body.clusterKey ? `world:${body.clusterKey}` : `world:${body.eventId ?? crypto.randomUUID()}`;
        const existing = storage.findAlertByFingerprint(fingerprint);
        if (existing) {
          return Response.json({ ok: true, alertId: existing.id, deduplicated: true });
        }
        const alertId = `world-${crypto.randomUUID()}`;
        const urgency =
          body.urgency === 'critical' || body.urgency === 'timely' || body.urgency === 'fyi'
            ? body.urgency
            : 'timely';
        const title = (body.title ?? 'World update').slice(0, 140);
        const category = (body.category ?? 'world_update').slice(0, 60);
        const text = body.text.trim();
        storage.saveAlert({
          id: alertId,
          fingerprint,
          category,
          urgency,
          title,
          text,
          status: 'sent',
          sentAt: now,
          expiresAt: now + 72 * 60 * 60_000,
        });
        await this.deliverProactiveWebMessage(body.userId, {
          alertId,
          text,
          urgency,
          category,
          title,
          ...(body.sourceUrl ? { sourceRef: body.sourceUrl } : {}),
          ...(Array.isArray(body.images) && body.images.length > 0 ? { images: body.images } : {}),
          ...(Array.isArray(body.files) && body.files.length > 0 ? { files: body.files } : {}),
          createdAt: now,
        });
        return Response.json({ ok: true, alertId });
      }
      return Response.json({ error: 'not_found' }, { status: 404 });
    } catch (err) {
      return Response.json(
        { error: 'text_session_error', message: err instanceof Error ? err.message : String(err) },
        { status: 500 },
      );
    }
  }

  private getChatClientWebSockets(): WebSocket[] {
    return this.ctx.getWebSockets('chat-client');
  }

  private handleChatClientWebSocket(request: Request, userId: string, deviceId: string): Response {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return Response.json({ error: 'upgrade_required' }, { status: 426 });
    }
    if (!userId) {
      return Response.json({ error: 'unauthorized' }, { status: 401 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, ['chat-client', `user:${userId}`]);
    server.serializeAttachment({
      kind: 'chat-client',
      userId,
      deviceId: deviceId || undefined,
    });

    const activeTurn = this.getActiveChatTurn();
    try {
      server.send(JSON.stringify({ type: 'connected', ts: Date.now(), activeTurn }));
    } catch {}

    // Resume any queued durable chat turn if the DO woke from hibernation.
    if (activeTurn && !this.chatDrainInFlight) {
      this.ctx.waitUntil(this.drainChatTurns());
    }

    // Gently ensure the proactive watcher alarm is armed when a web/desktop client connects.
    const existing = this.getState();
    if (!existing || existing.proactiveNextCheckAt === null) {
      this.ctx.waitUntil(this.handleProactiveSchedule(userId).catch(() => {}));
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  private broadcastToChatClients(
    event: Record<string, unknown>,
    excludeDeviceId?: string,
    excludeSocket?: WebSocket,
  ): number {
    const sockets = this.getChatClientWebSockets();
    if (sockets.length === 0) return 0;

    const payload = JSON.stringify(event);
    let delivered = 0;
    for (const ws of sockets) {
      if (excludeSocket && ws === excludeSocket) continue;
      if (excludeDeviceId) {
        try {
          const att = ws.deserializeAttachment() as { deviceId?: string } | null;
          if (att?.deviceId && att.deviceId === excludeDeviceId) continue;
        } catch {}
      }
      try {
        ws.send(payload);
        delivered += 1;
      } catch {
        try {
          ws.close(1011, 'send_failed');
        } catch {}
      }
    }
    return delivered;
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    this.ensureSchema();
    const raw = typeof message === 'string' ? message : new TextDecoder().decode(message);
    let data: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null) return;
      data = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const attachment = ws.deserializeAttachment() as {
      kind?: 'chat-client';
      userId?: string;
      deviceId?: string;
    } | null;

    if (attachment?.kind !== 'chat-client') return;

    if (data.type === 'ping') {
      try {
        ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
      } catch {}
      return;
    }
    if (data.type === 'chat.typing') {
      this.broadcastToChatClients(
        {
          type: 'chat.typing',
          active: Boolean(data.active),
          ...(typeof data.entryId === 'string' ? { entryId: data.entryId } : {}),
          ts: Date.now(),
        },
        undefined,
        ws,
      );
    }
  }

  async webSocketClose(ws: WebSocket, code: number, _reason: string, _wasClean: boolean): Promise<void> {
    try {
      ws.close(code, 'closed');
    } catch {}
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    try {
      ws.close(1011, 'error');
    } catch {}
  }

  private async loadProactiveAccountSettings(userId: string) {
    const row = await this.env.DB.prepare('select settings_json as settingsJson from user_settings where user_id = ?')
      .bind(userId)
      .first<{ settingsJson: string }>()
      .catch(() => null);
    return normalizeAccountSettings(parseSettingsJson(row?.settingsJson));
  }

  private async ensureChatMessagesColumns(): Promise<void> {
    await this.env.DB.prepare(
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
      .run()
      .catch(() => {});
    await ensureD1Columns(this.env.DB, 'chat_messages', [['meta_json', 'text']]);
  }

  private async deliverProactiveWebMessage(
    userId: string,
    payload: ProactiveDeliveryPayload,
  ): Promise<void> {
    await this.ensureChatMessagesColumns();
    const meta = {
      alertId: payload.alertId,
      urgency: payload.urgency,
      category: payload.category,
      title: payload.title,
      ...(payload.sourceRef ? { sourceRef: payload.sourceRef } : {}),
      ...(payload.watchId ? { watchId: payload.watchId } : {}),
      ...(payload.images && payload.images.length > 0 ? { images: payload.images } : {}),
      ...(payload.files && payload.files.length > 0 ? { files: payload.files } : {}),
    };
    const metaJson = JSON.stringify(meta);

    await this.env.DB.prepare(
      `insert into chat_messages (id, user_id, role, text, source, error, meta_json, created_at)
       values (?, ?, 'assistant', ?, 'proactive', null, ?, ?)`,
    )
      .bind(payload.alertId, userId, payload.text, metaJson, payload.createdAt)
      .run();

    this.broadcastToChatClients({
      type: 'chat.upsert',
      messages: [
        {
          id: payload.alertId,
          role: 'assistant',
          text: payload.text,
          source: 'proactive',
          meta,
          at: payload.createdAt,
        },
      ],
    });
    await sendPush(this.env, userId, payload);
  }

  private async handleProactiveSchedule(userId: string): Promise<{ ok: true; nextCheckAt: number | null }> {
    if (!userId) return { ok: true, nextCheckAt: null };
    const [accountSettings, location] = await Promise.all([
      this.loadProactiveAccountSettings(userId),
      loadUserLocation(this.env.DB, userId).catch(() => null),
    ]);
    const storage = this.getProactiveStorage();
    const now = Date.now();
    const activeWatches = storage.listActiveWatches(now);
    const delayMs = computeNextCheckDelayMs(
      accountSettings.proactive,
      activeWatches,
      now,
      location?.timezone,
    );
    if (delayMs <= 0) {
      const updated = this.upsertState(userId, { proactiveNextCheckAt: null });
      await this.scheduleNextAlarm(updated);
      return { ok: true, nextCheckAt: null };
    }
    const nextCheckAt = now + Math.max(10_000, delayMs);
    const updated = this.upsertState(userId, { proactiveNextCheckAt: nextCheckAt });
    await this.scheduleNextAlarm(updated);
    return { ok: true, nextCheckAt };
  }

  private async handleProactiveCreateWatch(input: {
    userId: string;
    title: string;
    details: string;
    condition?: string | null;
    dueAtIso: string;
    inMinutes?: number;
    inSeconds?: number;
    kind?: string;
    repeatEveryMinutes?: number | null;
    repeatEveryHours?: number | null;
    expiresAtIso?: string | null;
    resolveOnTrigger?: boolean;
    notifyOnExpiry?: boolean;
    sourceRef?: string | null;
  }): Promise<{ ok: boolean; watch?: Record<string, unknown>; error?: string }> {
    const built = buildWatchRecordFromInput(input, Date.now(), 'checkin');
    if (!built.ok) {
      return { ok: false, error: built.error };
    }
    const { watch } = built;
    this.getProactiveStorage().upsertWatch(watch);
    await this.handleProactiveSchedule(input.userId);
    return {
      ok: true,
      watch: {
        id: watch.id,
        kind: watch.kind,
        title: watch.title,
        details: watch.details,
        condition: watch.condition ?? null,
        dueAt: watch.dueAt,
        repeatEveryMinutes: watch.repeatEveryMinutes ?? null,
        repeatEveryHours: watch.repeatEveryHours ?? null,
        expiresAt: watch.expiresAt ?? null,
        resolveOnTrigger: watch.resolveOnTrigger !== false,
        notifyOnExpiry: watch.notifyOnExpiry === true,
        sourceRef: watch.sourceRef,
      },
    };
  }

  private async handleProactiveDeleteWatch(userId: string, watchId: string): Promise<{ ok: boolean }> {
    if (!watchId) return { ok: false };
    const deleted = this.getProactiveStorage().deleteWatch(watchId);
    if (userId) await this.handleProactiveSchedule(userId);
    return { ok: deleted };
  }

  private async handleProactiveStatus(userId: string): Promise<Record<string, unknown>> {
    const st = this.getState();
    const storage = this.getProactiveStorage();
    const accountSettings = userId ? await this.loadProactiveAccountSettings(userId) : null;
    const now = Date.now();
    const dayAgo = now - 24 * 60 * 60_000;
    const plans = storage.listSourcePlans();
    const recentAlerts = storage.listRecentAlerts(now - 7 * 24 * 60 * 60_000, 12);
    const activeWatches = storage.listActiveWatches(now);

    return {
      enabled: accountSettings?.proactive.enabled ?? true,
      nextCheckAt: st?.proactiveNextCheckAt ?? null,
      lastCheckAt: st?.lastProactiveCheckAt ?? null,
      sentToday: storage.countSentAlertsSince(dayAgo, true),
      maxDailyAlerts: accountSettings?.proactive.maxDailyAlerts ?? 3,
      watchedSources: plans.filter((p) => p.enabled).length,
      sources: plans.map((p) => ({
        connectionId: p.connectionId,
        serverName: p.serverName,
        enabled: p.enabled,
        calls: p.calls.length,
        failureCount: p.failureCount,
        backoffUntil: p.backoffUntil,
      })),
      activeWatches: activeWatches.map((w) => ({
        id: w.id,
        kind: w.kind,
        title: w.title,
        details: w.details,
        condition: w.condition ?? null,
        dueAt: w.dueAt,
        repeatEveryMinutes: w.repeatEveryMinutes ?? null,
        repeatEveryHours: w.repeatEveryHours ?? null,
        expiresAt: w.expiresAt ?? null,
        resolveOnTrigger: w.resolveOnTrigger !== false,
        notifyOnExpiry: w.notifyOnExpiry === true,
      })),
      recentAlerts,
    };
  }

  private async loadUpcomingPhysicalCalendarEvents(
    userId: string,
    sources: ConnectedMcpSource[],
    nowMs: number,
  ): Promise<LeaveNowEvent[]> {
    const calendarTool = sources
      .flatMap((source) =>
        source.readOnlyTools.map((tool) => ({
          sourceName: source.name,
          tool,
        })),
      )
      .find(({ sourceName, tool }) => {
        const hay = `${sourceName} ${tool.name} ${tool.qualifiedName}`.toLowerCase();
        const isCalendar = /\bcal(?:endar)?\b|gcal|agenda/.test(hay);
        const isListEvents = /(?:list|get|upcoming|agenda|search|find)[_-]?events?\b|^events?$/.test(
          tool.name.toLowerCase(),
        );
        return isCalendar && isListEvents;
      })?.tool;

    if (!calendarTool) return [];

    const startIso = new Date(nowMs).toISOString();
    const endIso = new Date(nowMs + 2 * 60 * 60_000).toISOString();
    const props =
      calendarTool.inputSchema &&
      typeof calendarTool.inputSchema === 'object' &&
      calendarTool.inputSchema.properties &&
      typeof calendarTool.inputSchema.properties === 'object'
        ? (calendarTool.inputSchema.properties as Record<string, unknown>)
        : {};

    const args: Record<string, unknown> = {};
    if ('calendarId' in props) args.calendarId = 'primary';
    if ('timeMin' in props) args.timeMin = startIso;
    else if ('startTime' in props) args.startTime = startIso;
    else if ('startDate' in props) args.startDate = startIso;
    else if ('start' in props) args.start = startIso;
    if ('timeMax' in props) args.timeMax = endIso;
    else if ('endTime' in props) args.endTime = endIso;
    else if ('endDate' in props) args.endDate = endIso;
    else if ('end' in props) args.end = endIso;
    if ('singleEvents' in props) args.singleEvents = true;
    if ('orderBy' in props) args.orderBy = 'startTime';
    if ('maxResults' in props) args.maxResults = 10;
    else if ('limit' in props) args.limit = 10;

    try {
      const res = await Promise.race([
        callCloudMcpTool(this.env, userId, calendarTool.qualifiedName, args),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 2_500)),
      ]);
      if (!res || res.isError) return [];

      const unwrapItems = (raw: unknown): unknown[] => {
        if (Array.isArray(raw)) return raw;
        if (!raw || typeof raw !== 'object') return [];
        const obj = raw as Record<string, unknown>;
        if (Array.isArray(obj.items)) return obj.items;
        if (Array.isArray(obj.events)) return obj.events;
        if (Array.isArray(obj.data)) return obj.data;
        if (Array.isArray(obj.content)) {
          const collected: unknown[] = [];
          for (const part of obj.content) {
            if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
              try {
                collected.push(...unwrapItems(JSON.parse((part as { text: string }).text)));
              } catch {
                // Non-JSON text chunk; ignore.
              }
            }
          }
          return collected;
        }
        return [];
      };

      const rawEvents = unwrapItems(res.result);
      const events: LeaveNowEvent[] = [];
      for (const entry of rawEvents) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const ev = entry as Record<string, unknown>;
        const rawLocation =
          typeof ev.location === 'string'
            ? ev.location
            : typeof ev.where === 'string'
              ? ev.where
              : typeof ev.place === 'string'
                ? ev.place
                : null;
        if (!isPhysicalEventLocation(rawLocation)) continue;

        const startObj = ev.start && typeof ev.start === 'object' ? (ev.start as Record<string, unknown>) : null;
        const rawStart =
          (typeof startObj?.dateTime === 'string' ? startObj.dateTime : null) ??
          (typeof ev.startTime === 'string' ? ev.startTime : null) ??
          (typeof ev.start === 'string' ? ev.start : null);
        if (!rawStart) continue;
        const startAtMs = Date.parse(rawStart);
        if (!Number.isFinite(startAtMs) || startAtMs <= nowMs || startAtMs > nowMs + 2 * 60 * 60_000) continue;

        const title =
          (typeof ev.summary === 'string' && ev.summary.trim()) ||
          (typeof ev.title === 'string' && ev.title.trim()) ||
          (typeof ev.subject === 'string' && ev.subject.trim()) ||
          'your appointment';
        const id =
          (typeof ev.id === 'string' && ev.id.trim()) ||
          (typeof ev.eventId === 'string' && ev.eventId.trim()) ||
          (typeof ev.uid === 'string' && ev.uid.trim()) ||
          `${title.toLowerCase().slice(0, 40)}:${startAtMs}`;

        events.push({
          id,
          title,
          startAtMs,
          location: rawLocation,
        });
      }
      return events;
    } catch {
      return [];
    }
  }

  private async handleProactiveCheck(userId: string, force = false): Promise<ProactiveRunSummary> {
    if (!userId) {
      return {
        ok: false,
        skippedReason: 'missing_user',
        checkedSources: 0,
        plannedSources: 0,
        newDeltas: 0,
        dueWatches: 0,
        triaged: false,
        candidates: 0,
        sent: 0,
        alerts: [],
        errors: [],
      };
    }
    if (this.proactiveCheckInFlight) {
      return {
        ok: true,
        skippedReason: 'already_running',
        checkedSources: 0,
        plannedSources: 0,
        newDeltas: 0,
        dueWatches: 0,
        triaged: false,
        candidates: 0,
        sent: 0,
        alerts: [],
        errors: [],
      };
    }

    this.proactiveCheckInFlight = true;
    const now = Date.now();
    const storage = this.getProactiveStorage();
    try {
      const accountSettings = await this.loadProactiveAccountSettings(userId);
      const [entitlement, rawAdapter, sources, location, memoryContext, recentChatRows] = await Promise.all([
        checkHostedEntitlement(this.env.DB, userId, EEVEE_PLAN.rates.proactiveCheckCredits, now).catch(() => ({
          allowed: true,
        })),
        resolveProactiveModelAdapter(this.env, userId, { settings: accountSettings }),
        listConnectedMcpSources(this.env, userId, isReadOnlyCandidate).catch(() => []),
        loadUserLocation(this.env.DB, userId).catch(() => null),
        new MemoryEngine(this.env.DB, userId).buildSessionMemoryContext({ maxRecentItems: 8 }).catch(() => ''),
        this.env.DB.prepare(
          'select role, text, created_at as createdAt from chat_messages where user_id = ? order by created_at desc limit 10',
        )
          .bind(userId)
          .all<{ role: string; text: string; createdAt: number }>()
          .then((r) => (r.results ?? []).reverse())
          .catch(() => []),
      ]);
      const adapter = entitlement.allowed ? rawAdapter : null;

      if (!adapter) {
        // Timers and plain reminders need no model: ring them anyway, and wake for the next one on time.
        const rung = await deliverDueDirectReminders({
          storage,
          now,
          onDeliver: (payload) => this.deliverProactiveWebMessage(userId, payload),
        });
        const nextReminderAt = storage
          .listActiveWatches(Date.now())
          .filter((w) => isZeroLlmReminder(w))
          .reduce<number | null>((min, w) => (min === null || w.dueAt < min ? w.dueAt : min), null);
        const candidates = [
          ...(nextReminderAt !== null ? [nextReminderAt] : []),
          ...(accountSettings.proactive.enabled ? [now + 30 * 60_000] : []),
        ];
        const updated = this.upsertState(userId, {
          lastProactiveCheckAt: now,
          proactiveNextCheckAt: candidates.length > 0 ? Math.max(Date.now() + 1_000, Math.min(...candidates)) : null,
        });
        await this.scheduleNextAlarm(updated);
        return {
          ok: true,
          skippedReason: 'no_model_key',
          checkedSources: 0,
          plannedSources: 0,
          newDeltas: 0,
          dueWatches: rung.length,
          triaged: false,
          candidates: 0,
          sent: rung.length,
          alerts: rung,
          errors: [],
        };
      }

      const memoryEngine = new MemoryEngine(this.env.DB, userId);
      const pulseWindow = detectAmbientPulseWindow(now, location?.timezone);
      const isMorningPulse = pulseWindow === 'morning';
      const [weather, activeMemoryItems, upcomingPhysicalEvents, pendingPulseWorldEvents] = await Promise.all([
        location
          ? fetchFastWeather(location, {
              timeoutMs: 800,
              waitUntil: (p) => this.ctx.waitUntil(p),
            }).catch(() => null)
          : Promise.resolve(null),
        isMorningPulse ? memoryEngine.listActiveItems({ limit: 15 }).catch(() => []) : Promise.resolve([]),
        this.loadUpcomingPhysicalCalendarEvents(userId, sources, now).catch(() => []),
        pulseWindow ? listPendingPulseWorldEvents(this.env.DB, userId, now, 4).catch(() => []) : Promise.resolve([]),
      ]);
      // Keep user's typed world stakes fresh in the background (internally throttled to 6h).
      this.ctx.waitUntil(syncUserWorldStakes(this.env.DB, userId, { nowMs: now }).catch(() => {}));
      const { timeContext, ambientContext } = buildAmbientContextStrings({ location, weather });
      const openLoopsBlock = isMorningPulse ? formatOpenLoopsForPulse(activeMemoryItems, 5) : '';
      const worldPulseBlock = pulseWindow ? formatWorldEventsForPulse(pendingPulseWorldEvents) : '';
      const effectiveMemoryContext = [
        memoryContext.trim(),
        openLoopsBlock && !memoryContext.includes(openLoopsBlock) ? openLoopsBlock : '',
        worldPulseBlock,
      ]
        .filter(Boolean)
        .join('\n\n');
      const leaveNow =
        upcomingPhysicalEvents.length > 0
          ? {
              events: upcomingPhysicalEvents,
              weather: weather
                ? {
                    ...(weather.rainChancePct !== undefined ? { rainChancePct: weather.rainChancePct } : {}),
                    ...(weather.condition ? { condition: weather.condition } : {}),
                  }
                : null,
              getTravelMinutes: async (destination: string): Promise<LeaveNowTravelEstimate | null> => {
                try {
                  const res = await executeGetTravelTime(
                    this.env,
                    userId,
                    { destination, mode: 'driving' },
                    { location, now },
                  );
                  if (!res || res.error) return null;
                  if (
                    typeof res.durationSeconds === 'number' &&
                    Number.isFinite(res.durationSeconds) &&
                    res.durationSeconds > 0
                  ) {
                    const minutes = Math.max(1, Math.round(res.durationSeconds / 60));
                    const delay = typeof res.trafficDelayMinutes === 'number' ? res.trafficDelayMinutes : 0;
                    return {
                      minutes,
                      ...(delay >= 5 ? { trafficNote: `${delay} min traffic delay` } : {}),
                    };
                  }
                  if (typeof res.summary === 'string') {
                    const match = /(\d{1,3})\s*(?:min|minute)/i.exec(res.summary);
                    if (match) {
                      const minutes = Number(match[1]);
                      if (Number.isFinite(minutes) && minutes > 0) {
                        return { minutes };
                      }
                    }
                  }
                  return null;
                } catch {
                  return null;
                }
              },
            }
          : undefined;
      const readMemoryTools = MEMORY_LIVE_TOOLS.filter((t) => t.name === 'recall_memory').map((t) => ({
        name: String(t.name),
        description: String(t.description ?? ''),
        parameters: (t.parameters as Record<string, unknown>) ?? { type: 'object', properties: {} },
      }));

      const summary = await runProactiveCheck({
        adapter,
        storage,
        settings: accountSettings.proactive,
        sources,
        callMcpTool: (qualifiedName, args) => callCloudMcpTool(this.env, userId, qualifiedName, args),
        delegateTask: this.env.TASKS
          ? async ({ title, task, target }) => {
              const cleanedTitle = cleanTaskTitle(title, task);
              const requestedTarget = target === 'computer' ? 'computer' : 'cloud';
              const taskStub = this.env.TASKS.get(this.env.TASKS.idFromName(`user:${userId}`));
              const taskRes = await taskStub.fetch('https://task-coordinator/tasks', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  userId,
                  description: task,
                  ...(cleanedTitle ? { title: cleanedTitle } : {}),
                  target: requestedTarget,
                  sessionId: 'proactive',
                  urgency: 'routine',
                }),
              });
              const data = (await taskRes.json().catch(() => ({}))) as Record<string, unknown>;
              if (!taskRes.ok) {
                return {
                  error: typeof data.message === 'string' ? data.message : 'Could not start agent work.',
                  note: 'Nothing is running. Tell the user in one short line what is missing.',
                };
              }
              const taskId = typeof data.taskId === 'string' ? data.taskId : '';
              const status = typeof data.status === 'string' ? data.status : 'provisioning';
              if (taskId) {
                this.broadcastToChatClients({
                  type: 'task.updated',
                  taskId,
                  status,
                });
              }
              return {
                ok: true,
                taskId,
                status,
                note: 'Started. The chat already shows this work live with its title, so reply with exactly [NO_REPLY] unless you have something else to add.',
              };
            }
          : undefined,
        memoryTools: readMemoryTools,
        executeMemoryTool: async (name, args) => {
          if (!isMemoryToolName(name)) return { error: `Unknown memory tool: ${name}` };
          const outcome = await executeMemoryTool(memoryEngine, name, args, 'proactive');
          return typeof outcome.result === 'object' && outcome.result !== null && !Array.isArray(outcome.result)
            ? (outcome.result as Record<string, unknown>)
            : { result: outcome.result };
        },
        memoryContext: effectiveMemoryContext,
        timeContext,
        ...(ambientContext ? { ambientContext } : {}),
        ...(location?.timezone ? { timeZone: location.timezone } : {}),
        ...(leaveNow ? { leaveNow } : {}),
        recentChatMessages: recentChatRows,
        onDeliver: (payload) => this.deliverProactiveWebMessage(userId, payload),
        force,
        now,
      });
      if (summary.ambientPulse && pendingPulseWorldEvents.length > 0) {
        await markPulseWorldEventsConsumed(
          this.env.DB,
          pendingPulseWorldEvents.map((e) => e.deliveryId),
          now,
        ).catch(() => {});
      }
      if (summary.errors.length > 0) {
        console.error('proactive_check_errors', JSON.stringify({ userId, errors: summary.errors }));
      }

      if (summary.triaged || summary.gatedSilent) {
        const minuteBucket = Math.floor(now / 60_000);
        const credits = summary.triaged ? EEVEE_PLAN.rates.proactiveCheckCredits : 0;
        const metered = await recordUsageEvent(this.env.DB, {
          userId,
          idempotencyKey: `proactive:${userId}:${minuteBucket}`,
          kind: 'proactive',
          credits,
          rawQuantity: summary.usage ? summary.usage.totalTokens : 1,
          model: summary.modelId?.replace(/^google:/, '') ?? undefined,
          meta: {
            dueWatches: summary.dueWatches,
            sent: summary.sent,
            ...(summary.gatedSilent ? { gatedSilent: true } : {}),
            ...(summary.usage ? { usage: summary.usage } : {}),
          },
          now,
        }).catch(() => null);
        if (metered && credits > 0) {
          maybeScheduleBulkFlush(this.env, userId, metered.pendingCount, (p) => this.ctx.waitUntil(p));
        }
      }

      const activeWatches = storage.listActiveWatches(Date.now());
      const delayMs = computeNextCheckDelayMs(
        accountSettings.proactive,
        activeWatches,
        Date.now(),
        location?.timezone,
      );
      const updated = this.upsertState(userId, {
        lastProactiveCheckAt: now,
        proactiveNextCheckAt: delayMs > 0 ? Date.now() + delayMs : null,
      });
      await this.scheduleNextAlarm(updated);
      return summary;
    } finally {
      this.proactiveCheckInFlight = false;
    }
  }

  private async handleProactiveFeedback(input: {
    userId: string;
    alertId: string;
    status: ProactiveAlertStatus;
  }): Promise<{ ok: boolean }> {
    const allowed: ProactiveAlertStatus[] = ['dismissed', 'snoozed', 'resolved'];
    if (!input.alertId || !allowed.includes(input.status)) {
      return { ok: false };
    }
    const updated = this.getProactiveStorage().updateAlertStatus(input.alertId, input.status);

    // Reflect dismissal in D1 chat_messages.meta_json and sync across open web/desktop tabs.
    if (input.userId && input.status === 'dismissed') {
      await recordWorldDeliveryFeedback(this.env.DB, {
        userId: input.userId,
        alertId: input.alertId,
        outcome: 'dismissed',
      }).catch(() => {});
      await this.ensureChatMessagesColumns();
      const row = await this.env.DB.prepare(
        'select id, role, text, source, meta_json as metaJson, created_at as at from chat_messages where user_id = ? and id = ?',
      )
        .bind(input.userId, input.alertId)
        .first<{ id: string; role: string; text: string; source: string; metaJson: string | null; at: number }>()
        .catch(() => null);
      if (row) {
        let meta: Record<string, unknown> = {};
        try {
          if (row.metaJson) meta = JSON.parse(row.metaJson) as Record<string, unknown>;
        } catch {}
        meta.dismissed = true;
        await this.env.DB.prepare('update chat_messages set meta_json = ? where user_id = ? and id = ?')
          .bind(JSON.stringify(meta), input.userId, input.alertId)
          .run()
          .catch(() => {});
        this.broadcastToChatClients({
          type: 'chat.upsert',
          messages: [
            {
              id: row.id,
              role: 'assistant',
              text: row.text,
              source: 'proactive',
              meta,
              at: row.at,
            },
          ],
        });
      }
    }

    return { ok: updated };
  }

  async alarm(): Promise<void> {
    this.ensureSchema();
    if (this.getActiveChatTurn() !== null && !this.chatDrainInFlight) {
      await this.drainChatTurns().catch((err) => {
        console.error('durable_chat_drain_failed', err instanceof Error ? err.message : String(err));
      });
    }

    let st = this.getState();
    if (
      st &&
      st.proactiveNextCheckAt !== null &&
      Date.now() >= st.proactiveNextCheckAt &&
      !this.proactiveCheckInFlight
    ) {
      await this.handleProactiveCheck(st.userId, false).catch((err) => {
        console.error('proactive_check_failed', err instanceof Error ? err.message : String(err));
      });
      st = this.getState() ?? st;
    }

    await this.scheduleNextAlarm(st);
  }
}
