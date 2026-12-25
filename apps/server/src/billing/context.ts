/**
 * Compact, low-context plan awareness formatter for Eevee (Chat & Voice).
 *
 * Keeps token overhead minimal (~18–30 tokens) while letting Eevee accurately
 * answer questions about the user's plan, renewal/ending dates, or usage limits
 * and give a single subtle, non-spammy heads-up only when genuinely helpful.
 */

import type { BillingSummary } from '@eevee/shared';

function formatShortDate(epochMs: number | null): string {
  if (!epochMs) return '';
  return new Date(epochMs).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

/**
 * Static 1-sentence guidance kept in the prompt-cacheable prefix so Eevee knows
 * how to use the compact `Eevee plan:` line without ever being spammy.
 */
export const EEVEE_PLAN_AWARENESS_GUIDANCE =
  'You can see a compact "Eevee plan:" status line. Never bring up billing, renewals, or usage unprompted during normal usage; if the user asks, answer plainly with those facts, and if the plan is ending soon, past due, or nearly out of monthly usage, give at most one brief casual heads-up when natural and never nag.';

/**
 * Formats a compact single-line plan note (~18–30 tokens) for volatile turn context.
 * Returns empty string if no billing summary is available.
 */
export function formatPlanAwarenessContext(
  summary: BillingSummary | null | undefined,
  now = Date.now(),
): string {
  if (!summary) return '';

  const pct = Math.max(0, Math.min(100, Math.round(summary.usagePercent)));
  const endDate = formatShortDate(summary.currentPeriodEnd);
  const daysLeft =
    summary.currentPeriodEnd && summary.currentPeriodEnd > now
      ? Math.max(1, Math.ceil((summary.currentPeriodEnd - now) / (24 * 60 * 60 * 1000)))
      : 0;

  if (summary.noticeLevel === 'past_due') {
    return `Eevee plan: payment past due (${pct}% used). Mention gently once if natural so they can update billing in Settings.`;
  }

  if (summary.noticeLevel === 'inactive') {
    return 'Eevee plan: inactive ($29/mo required). Direct briefly to Settings to subscribe if asked.';
  }

  if (summary.noticeLevel === 'limit_reached') {
    return `Eevee plan: monthly limit reached (100% used${endDate ? `, resets ${endDate}` : ''}).`;
  }

  if (summary.noticeLevel === 'legacy_migration') {
    return `Eevee plan: migrating from legacy API keys (${daysLeft}d left${endDate ? `, ends ${endDate}` : ''}, ${pct}% used). Mention gently once if natural that Eevee is moving to a hosted $29/mo plan in Settings (old keys are cleared automatically); never nag.`;
  }

  if (summary.noticeLevel === 'usage_critical') {
    return `Eevee plan: active, ${pct}% of monthly limit used (nearly out${endDate ? `, resets ${endDate}` : ''}). Mention briefly once if helpful; never spam.`;
  }

  if (summary.noticeLevel === 'ending_soon') {
    return `Eevee plan: ends in ${daysLeft}d${endDate ? ` (${endDate})` : ''}, ${pct}% used. Mention briefly once if natural; never nag.`;
  }

  if (summary.noticeLevel === 'usage_high') {
    return `Eevee plan: active, ${pct}% of monthly limit used${endDate ? `, resets ${endDate}` : ''}. Mention briefly only if relevant; never nag.`;
  }

  const renewalNote = summary.cancelAtPeriodEnd
    ? endDate
      ? `ends ${endDate}`
      : 'canceling'
    : endDate
      ? `renews ${endDate}`
      : 'active';

  return `Eevee plan: ${summary.status}, ${pct}% used, ${renewalNote}. Mention only if asked.`;
}
