/**
 * Outbound email sending from the user's `<handle>@eevee.work` address via Cloudflare
 * Email Service (`env.EMAIL.send`), with `In-Reply-To` / `References` threading and
 * explicit confirmation gating before emailing external recipients.
 *
 * Pure module (zero `cloudflare:workers` imports).
 */

import type { Env } from '../env.js';
import { ensureEmailTables, ensureUserEmailHandle } from './handles.js';

export interface SendEeveeEmailArgs {
  to?: unknown;
  subject?: unknown;
  body?: unknown;
  replyToEmailId?: unknown;
  confirmed?: unknown;
}

export interface SendEeveeEmailResult {
  ok: boolean;
  sent?: boolean;
  needsConfirmation?: boolean;
  error?: string;
  preview?: {
    from: string;
    to: string;
    subject: string;
    body: string;
    inReplyTo?: string | null;
  };
  note?: string;
}

const SIMPLE_EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

export async function executeSendEeveeEmail(
  env: Pick<Env, 'DB' | 'EMAIL' | 'DEV'>,
  user: { id: string; email: string; name?: string | null },
  args: SendEeveeEmailArgs,
): Promise<SendEeveeEmailResult> {
  await ensureEmailTables(env.DB);
  const handle = await ensureUserEmailHandle(env.DB, user);

  let to = typeof args.to === 'string' ? args.to.trim().toLowerCase() : '';
  let subject = typeof args.subject === 'string' ? args.subject.trim().slice(0, 240) : '';
  const body = typeof args.body === 'string' ? args.body.trim().slice(0, 12_000) : '';
  const replyToEmailId = typeof args.replyToEmailId === 'string' ? args.replyToEmailId.trim() : '';
  const confirmed = args.confirmed === true;

  let inReplyTo: string | null = null;
  let references: string | null = null;

  if (replyToEmailId) {
    const orig = await env.DB.prepare(
      `select sender_email as senderEmail, subject, message_id as messageId, in_reply_to as inReplyTo
       from inbound_emails
       where id = ? and user_id = ?
       limit 1`,
    )
      .bind(replyToEmailId, user.id)
      .first<{
        senderEmail: string;
        subject: string;
        messageId: string | null;
        inReplyTo: string | null;
      }>()
      .catch(() => null);
    if (orig) {
      if (!to) to = orig.senderEmail.trim().toLowerCase();
      if (!subject) {
        subject = /^re:/i.test(orig.subject) ? orig.subject : `Re: ${orig.subject || 'Your email'}`;
      }
      if (orig.messageId) {
        inReplyTo = orig.messageId;
        references = orig.inReplyTo ? `${orig.inReplyTo} ${orig.messageId}` : orig.messageId;
      }
    }
  }

  if (!to || !SIMPLE_EMAIL_RE.test(to)) {
    return { ok: false, error: 'Provide a valid recipient email address.' };
  }
  if (!subject) {
    return { ok: false, error: 'Provide an email subject.' };
  }
  if (!body) {
    return { ok: false, error: 'Provide the email body text.' };
  }

  const isSelfRecipient = to === user.email.trim().toLowerCase();
  const fromAddress = handle.address;
  const senderDisplayName = user.name?.trim() ? `${user.name.trim()} (via Eevee)` : 'Eevee';

  if (!isSelfRecipient && !confirmed) {
    return {
      ok: true,
      sent: false,
      needsConfirmation: true,
      preview: {
        from: fromAddress,
        to,
        subject,
        body,
        ...(inReplyTo ? { inReplyTo } : {}),
      },
      note: 'Not sent yet. Show the user the exact recipient, subject, and short summary in plain text and ask them to confirm before calling send_email again with confirmed: true.',
    };
  }

  const headers: Record<string, string> = {};
  if (inReplyTo) headers['In-Reply-To'] = inReplyTo;
  if (references) headers['References'] = references;

  if (!env.EMAIL) {
    if (env.DEV === '1') {
      return {
        ok: true,
        sent: true,
        preview: { from: fromAddress, to, subject, body, ...(inReplyTo ? { inReplyTo } : {}) },
        note: 'Simulated send in local dev (EMAIL binding unbound).',
      };
    }
    return { ok: false, error: 'Outbound email service is not configured on this server.' };
  }

  try {
    await env.EMAIL.send({
      from: { email: fromAddress, name: senderDisplayName },
      to,
      subject,
      text: body,
      replyTo: { email: fromAddress, name: senderDisplayName },
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    });
    return {
      ok: true,
      sent: true,
      preview: {
        from: fromAddress,
        to,
        subject,
        body,
        ...(inReplyTo ? { inReplyTo } : {}),
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to send email.',
    };
  }
}
