/**
 * SQLite-backed `ProactiveStorage` implementation for Durable Object storage.
 * Keeps `TextSession` lean and makes proactive persistence easy to reason about.
 */

import type {
  ProactiveAlertRecord,
  ProactiveAlertStatus,
  ProactivePlannedCall,
  ProactiveSourceCursor,
  ProactiveSourcePlan,
  ProactiveStorage,
  ProactiveUrgency,
  ProactiveWatchRecord,
} from './types.js';

export const PROACTIVE_SCHEMA_SQL = `
  create table if not exists proactive_source_plans (
    connection_id text primary key,
    server_name text not null,
    tools_hash text not null,
    enabled integer not null default 1,
    calls_json text not null default '[]',
    failure_count integer not null default 0,
    backoff_until integer,
    updated_at integer not null
  );
  create table if not exists proactive_cursors (
    source_key text primary key,
    last_hash text,
    last_polled_at integer not null
  );
  create table if not exists proactive_seen_items (
    source_key text not null,
    fingerprint text not null,
    seen_at integer not null,
    primary key (source_key, fingerprint)
  );
  create table if not exists proactive_watches (
    id text primary key,
    kind text not null,
    title text not null,
    details text not null,
    condition text,
    due_at integer not null,
    source_ref text,
    repeat_every_minutes integer,
    repeat_every_hours integer,
    expires_at integer,
    resolve_on_trigger integer not null default 1,
    notify_on_expiry integer not null default 0,
    last_observation text,
    last_checked_at integer,
    state text not null default 'active',
    created_at integer not null,
    updated_at integer not null
  );
  create table if not exists proactive_alerts (
    id text primary key,
    fingerprint text not null,
    category text not null,
    urgency text not null,
    title text not null,
    text text not null,
    status text not null default 'sent',
    sent_at integer not null,
    expires_at integer
  );
  create index if not exists idx_proactive_alerts_sent on proactive_alerts(sent_at desc);
  create index if not exists idx_proactive_alerts_fp on proactive_alerts(fingerprint);
`;

function parseCallsJson(raw: string): ProactivePlannedCall[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as ProactivePlannedCall[]) : [];
  } catch {
    return [];
  }
}

export class DurableObjectProactiveStorage implements ProactiveStorage {
  constructor(private readonly sql: SqlStorage) {}

  ensureSchema(): void {
    this.sql.exec(PROACTIVE_SCHEMA_SQL);
    const migrations = [
      'alter table proactive_watches add column repeat_every_hours integer',
      'alter table proactive_watches add column expires_at integer',
      'alter table proactive_watches add column condition text',
      'alter table proactive_watches add column repeat_every_minutes integer',
      'alter table proactive_watches add column resolve_on_trigger integer not null default 1',
      'alter table proactive_watches add column notify_on_expiry integer not null default 0',
      'alter table proactive_watches add column last_observation text',
      'alter table proactive_watches add column last_checked_at integer',
    ];
    for (const stmt of migrations) {
      try {
        this.sql.exec(stmt);
      } catch {}
    }
  }

  getSourcePlan(connectionId: string): ProactiveSourcePlan | null {
    const row =
      this.sql
        .exec<{
          [key: string]: SqlStorageValue;
          connectionId: string;
          serverName: string;
          toolsHash: string;
          enabled: number;
          callsJson: string;
          failureCount: number;
          backoffUntil: number | null;
          updatedAt: number;
        }>(
          `select connection_id as connectionId, server_name as serverName, tools_hash as toolsHash,
                  enabled, calls_json as callsJson, failure_count as failureCount,
                  backoff_until as backoffUntil, updated_at as updatedAt
           from proactive_source_plans where connection_id = ?`,
          connectionId,
        )
        .toArray()[0] ?? null;
    if (!row) return null;
    return {
      connectionId: row.connectionId,
      serverName: row.serverName,
      toolsHash: row.toolsHash,
      enabled: row.enabled === 1,
      calls: parseCallsJson(row.callsJson),
      failureCount: row.failureCount,
      backoffUntil: row.backoffUntil,
      updatedAt: row.updatedAt,
    };
  }

  saveSourcePlan(plan: ProactiveSourcePlan): void {
    this.sql.exec(
      `insert into proactive_source_plans
        (connection_id, server_name, tools_hash, enabled, calls_json, failure_count, backoff_until, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(connection_id) do update set
         server_name = excluded.server_name,
         tools_hash = excluded.tools_hash,
         enabled = excluded.enabled,
         calls_json = excluded.calls_json,
         failure_count = excluded.failure_count,
         backoff_until = excluded.backoff_until,
         updated_at = excluded.updated_at`,
      plan.connectionId,
      plan.serverName,
      plan.toolsHash,
      plan.enabled ? 1 : 0,
      JSON.stringify(plan.calls),
      plan.failureCount,
      plan.backoffUntil,
      plan.updatedAt,
    );
  }

  listSourcePlans(): ProactiveSourcePlan[] {
    return this.sql
      .exec<{
        [key: string]: SqlStorageValue;
        connectionId: string;
        serverName: string;
        toolsHash: string;
        enabled: number;
        callsJson: string;
        failureCount: number;
        backoffUntil: number | null;
        updatedAt: number;
      }>(
        `select connection_id as connectionId, server_name as serverName, tools_hash as toolsHash,
                enabled, calls_json as callsJson, failure_count as failureCount,
                backoff_until as backoffUntil, updated_at as updatedAt
         from proactive_source_plans order by server_name asc`,
      )
      .toArray()
      .map((row) => ({
        connectionId: row.connectionId,
        serverName: row.serverName,
        toolsHash: row.toolsHash,
        enabled: row.enabled === 1,
        calls: parseCallsJson(row.callsJson),
        failureCount: row.failureCount,
        backoffUntil: row.backoffUntil,
        updatedAt: row.updatedAt,
      }));
  }

  getCursor(sourceKey: string): ProactiveSourceCursor | null {
    const row =
      this.sql
        .exec<{
          [key: string]: SqlStorageValue;
          sourceKey: string;
          lastHash: string | null;
          lastPolledAt: number;
        }>(
          'select source_key as sourceKey, last_hash as lastHash, last_polled_at as lastPolledAt from proactive_cursors where source_key = ?',
          sourceKey,
        )
        .toArray()[0] ?? null;
    if (!row) return null;
    return {
      sourceKey: row.sourceKey,
      lastHash: row.lastHash,
      lastPolledAt: row.lastPolledAt,
    };
  }

  saveCursor(cursor: ProactiveSourceCursor): void {
    this.sql.exec(
      `insert into proactive_cursors (source_key, last_hash, last_polled_at)
       values (?, ?, ?)
       on conflict(source_key) do update set
         last_hash = excluded.last_hash,
         last_polled_at = excluded.last_polled_at`,
      cursor.sourceKey,
      cursor.lastHash,
      cursor.lastPolledAt,
    );
  }

  hasSeenItem(sourceKey: string, fingerprint: string): boolean {
    const row =
      this.sql
        .exec<{ c: number }>(
          'select count(*) as c from proactive_seen_items where source_key = ? and fingerprint = ?',
          sourceKey,
          fingerprint,
        )
        .toArray()[0] ?? null;
    return (row?.c ?? 0) > 0;
  }

  markItemsSeen(sourceKey: string, fingerprints: string[], now: number): void {
    for (const fp of fingerprints) {
      this.sql.exec(
        'insert or replace into proactive_seen_items (source_key, fingerprint, seen_at) values (?, ?, ?)',
        sourceKey,
        fp,
        now,
      );
    }
    // Bound per-source cache to the 200 freshest seen items.
    this.sql.exec(
      `delete from proactive_seen_items
       where source_key = ? and fingerprint not in (
         select fingerprint from proactive_seen_items where source_key = ? order by seen_at desc limit 200
       )`,
      sourceKey,
      sourceKey,
    );
  }

  listActiveWatches(now: number): ProactiveWatchRecord[] {
    // Expire old one-shot watches or past-expiry watches quietly so storage stays bounded.
    // Watches with notify_on_expiry = 1 keep a 24h window past expires_at so the engine can run
    // one final expiry check before retiring them.
    const dayAgo = now - 24 * 60 * 60_000;
    this.sql.exec(
      `update proactive_watches
       set state = 'resolved', updated_at = ?
       where state in ('active', 'nudged')
         and (
           (expires_at is not null and notify_on_expiry = 0 and expires_at < ?)
           or (expires_at is not null and notify_on_expiry = 1 and expires_at < ?)
           or (repeat_every_hours is null and repeat_every_minutes is null and due_at < ?)
         )`,
      now,
      now,
      dayAgo,
      dayAgo,
    );
    return this.sql
      .exec<{
        [key: string]: SqlStorageValue;
        id: string;
        kind: string;
        title: string;
        details: string;
        condition: string | null;
        dueAt: number;
        sourceRef: string | null;
        repeatEveryMinutes: number | null;
        repeatEveryHours: number | null;
        expiresAt: number | null;
        resolveOnTrigger: number | null;
        notifyOnExpiry: number | null;
        lastObservation: string | null;
        lastCheckedAt: number | null;
        state: string;
        createdAt: number;
        updatedAt: number;
      }>(
        `select id, kind, title, details, condition, due_at as dueAt, source_ref as sourceRef,
                repeat_every_minutes as repeatEveryMinutes, repeat_every_hours as repeatEveryHours,
                expires_at as expiresAt, resolve_on_trigger as resolveOnTrigger,
                notify_on_expiry as notifyOnExpiry, last_observation as lastObservation,
                last_checked_at as lastCheckedAt, state, created_at as createdAt, updated_at as updatedAt
         from proactive_watches where state = 'active' order by due_at asc limit 40`,
      )
      .toArray()
      .map((r) => ({
        id: r.id,
        kind: r.kind,
        title: r.title,
        details: r.details,
        condition: r.condition,
        dueAt: r.dueAt,
        sourceRef: r.sourceRef,
        repeatEveryMinutes: r.repeatEveryMinutes,
        repeatEveryHours: r.repeatEveryHours,
        expiresAt: r.expiresAt,
        resolveOnTrigger: r.resolveOnTrigger === 0 ? false : true,
        notifyOnExpiry: r.notifyOnExpiry === 1,
        lastObservation: r.lastObservation,
        lastCheckedAt: r.lastCheckedAt,
        state: r.state === 'nudged' ? 'nudged' : r.state === 'resolved' ? 'resolved' : 'active',
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      }));
  }

  upsertWatch(watch: ProactiveWatchRecord): void {
    this.sql.exec(
      `insert into proactive_watches (
         id, kind, title, details, condition, due_at, source_ref,
         repeat_every_minutes, repeat_every_hours, expires_at,
         resolve_on_trigger, notify_on_expiry, last_observation, last_checked_at,
         state, created_at, updated_at
       )
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(id) do update set
         kind = excluded.kind,
         title = excluded.title,
         details = excluded.details,
         condition = excluded.condition,
         due_at = excluded.due_at,
         source_ref = excluded.source_ref,
         repeat_every_minutes = excluded.repeat_every_minutes,
         repeat_every_hours = excluded.repeat_every_hours,
         expires_at = excluded.expires_at,
         resolve_on_trigger = excluded.resolve_on_trigger,
         notify_on_expiry = excluded.notify_on_expiry,
         last_observation = excluded.last_observation,
         last_checked_at = excluded.last_checked_at,
         state = excluded.state,
         updated_at = excluded.updated_at`,
      watch.id,
      watch.kind,
      watch.title,
      watch.details,
      watch.condition ?? null,
      watch.dueAt,
      watch.sourceRef,
      watch.repeatEveryMinutes ?? null,
      watch.repeatEveryHours ?? null,
      watch.expiresAt ?? null,
      watch.resolveOnTrigger === false ? 0 : 1,
      watch.notifyOnExpiry === true ? 1 : 0,
      watch.lastObservation ?? null,
      watch.lastCheckedAt ?? null,
      watch.state,
      watch.createdAt,
      watch.updatedAt,
    );
  }

  deleteWatch(id: string): boolean {
    const before =
      this.sql.exec<{ c: number }>('select count(*) as c from proactive_watches where id = ?', id).toArray()[0]?.c ?? 0;
    if (before === 0) return false;
    this.sql.exec('delete from proactive_watches where id = ?', id);
    return true;
  }

  markWatchState(id: string, state: ProactiveWatchRecord['state'], now: number): void {
    this.sql.exec(
      'update proactive_watches set state = ?, updated_at = ? where id = ?',
      state,
      now,
      id,
    );
  }

  listRecentAlerts(sinceMs: number, limit = 20): ProactiveAlertRecord[] {
    return this.sql
      .exec<{
        [key: string]: SqlStorageValue;
        id: string;
        fingerprint: string;
        category: string;
        urgency: string;
        title: string;
        text: string;
        status: string;
        sentAt: number;
        expiresAt: number | null;
      }>(
        `select id, fingerprint, category, urgency, title, text, status,
                sent_at as sentAt, expires_at as expiresAt
         from proactive_alerts where sent_at >= ? order by sent_at desc limit ?`,
        sinceMs,
        limit,
      )
      .toArray()
      .map((r) => ({
        id: r.id,
        fingerprint: r.fingerprint,
        category: r.category,
        urgency: (r.urgency === 'critical' || r.urgency === 'timely' ? r.urgency : 'fyi') as ProactiveUrgency,
        title: r.title,
        text: r.text,
        status: (r.status === 'dismissed' || r.status === 'snoozed' || r.status === 'resolved'
          ? r.status
          : 'sent') as ProactiveAlertStatus,
        sentAt: r.sentAt,
        expiresAt: r.expiresAt,
      }));
  }

  findAlertByFingerprint(fingerprint: string): ProactiveAlertRecord | null {
    const row =
      this.sql
        .exec<{
          [key: string]: SqlStorageValue;
          id: string;
          fingerprint: string;
          category: string;
          urgency: string;
          title: string;
          text: string;
          status: string;
          sentAt: number;
          expiresAt: number | null;
        }>(
          `select id, fingerprint, category, urgency, title, text, status,
                  sent_at as sentAt, expires_at as expiresAt
           from proactive_alerts where fingerprint = ? order by sent_at desc limit 1`,
          fingerprint,
        )
        .toArray()[0] ?? null;
    if (!row) return null;
    return {
      id: row.id,
      fingerprint: row.fingerprint,
      category: row.category,
      urgency: (row.urgency === 'critical' || row.urgency === 'timely' ? row.urgency : 'fyi') as ProactiveUrgency,
      title: row.title,
      text: row.text,
      status: (row.status === 'dismissed' || row.status === 'snoozed' || row.status === 'resolved'
        ? row.status
        : 'sent') as ProactiveAlertStatus,
      sentAt: row.sentAt,
      expiresAt: row.expiresAt,
    };
  }

  saveAlert(alert: ProactiveAlertRecord): void {
    this.sql.exec(
      `insert or replace into proactive_alerts
        (id, fingerprint, category, urgency, title, text, status, sent_at, expires_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      alert.id,
      alert.fingerprint,
      alert.category,
      alert.urgency,
      alert.title,
      alert.text,
      alert.status,
      alert.sentAt,
      alert.expiresAt,
    );
    // Keep only the latest 120 alerts.
    this.sql.exec(
      `delete from proactive_alerts where id not in (
        select id from proactive_alerts order by sent_at desc limit 120
      )`,
    );
  }

  updateAlertStatus(id: string, status: ProactiveAlertStatus): boolean {
    const before = this.sql
      .exec<{ c: number }>('select count(*) as c from proactive_alerts where id = ?', id)
      .toArray()[0]?.c ?? 0;
    if (before === 0) return false;
    this.sql.exec('update proactive_alerts set status = ? where id = ?', status, id);
    return true;
  }

  countSentAlertsSince(sinceMs: number, excludeCritical = false): number {
    if (excludeCritical) {
      return (
        this.sql
          .exec<{ c: number }>(
            "select count(*) as c from proactive_alerts where sent_at >= ? and status != 'resolved' and urgency != 'critical'",
            sinceMs,
          )
          .toArray()[0]?.c ?? 0
      );
    }
    return (
      this.sql
        .exec<{ c: number }>(
          'select count(*) as c from proactive_alerts where sent_at >= ?',
          sinceMs,
        )
        .toArray()[0]?.c ?? 0
    );
  }
}
