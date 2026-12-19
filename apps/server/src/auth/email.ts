// Adapted from handlemotion/dorks apps/cloud/src/email.ts
import type { Env } from '../env.js';

/** Send transactional email through Cloudflare Email Service (`EMAIL` send_email binding). */
export async function sendSignInCode(env: Env, email: string, otp: string): Promise<void> {
  if (env.DEV === '1') {
    console.log(`[dev] sign-in code for ${email}: ${otp}`);
  }
  const fromEmail = env.EMAIL_FROM?.trim() || 'sign-in@eevee.work';
  if (!env.EMAIL) {
    if (env.DEV === '1') return;
    throw new Error('EMAIL binding is not configured');
  }
  try {
    await env.EMAIL.send({
      from: { email: fromEmail, name: 'Eevee' },
      to: email,
      subject: `${otp} is your Eevee sign-in code`,
      text: `Your Eevee sign-in code is ${otp}. It expires in 10 minutes.\n\nIf you didn't ask for it, you can ignore this email.`,
      html: `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:420px;margin:0 auto;padding:24px;color:#111">` +
        `<h2 style="margin:0 0 12px;font-size:18px">Sign in to Eevee</h2>` +
        `<p style="margin:0 0 16px;color:#555;font-size:14px">Enter this 6-digit code to finish signing in. It expires in 10 minutes.</p>` +
        `<div style="font-size:28px;font-weight:700;letter-spacing:6px;padding:14px 18px;background:#f4f4f5;border-radius:10px;text-align:center;font-family:ui-monospace,SFMono-Regular,monospace">${otp}</div>` +
        `<p style="margin:16px 0 0;color:#888;font-size:12px">If you didn't request this code, ignore this email.</p>` +
        `</div>`,
    });
  } catch (error) {
    const code = (error as { code?: string })?.code ?? '';
    const message = error instanceof Error ? error.message : String(error);
    console.error('email send failed', code, message);
    if (env.DEV !== '1') throw new Error('Could not send sign-in code');
  }
}
