import type { ToolOutcome, ToolRegistration } from '../router.js';

/**
 * send_email is irreversible: it speaks as the user to a real person. It is
 * BLOCKING, so the recipient and the exact words are confirmed first.
 *
 * TODO(credentials): wire the Gmail MCP tool (or another mail provider) as the
 * sender. Until then this tool returns email_not_configured and sends nothing.
 */
export function createSendEmailTool(): ToolRegistration {
  return {
    definition: {
      name: 'send_email',
      description: 'Send an email as the user. Irreversible, so it requires confirmation.',
      effect: 'BLOCKING',
      idempotent: true,
      confirmationLabel: 'Send email',
      inputSchema: {
        type: 'object',
        properties: {
          to: { type: 'string', description: 'Recipient email address.' },
          subject: { type: 'string' },
          body: { type: 'string' },
        },
        required: ['to', 'subject', 'body'],
        additionalProperties: false,
      },
    },
    describe: (input) => {
      const raw = (input ?? {}) as Record<string, unknown>;
      const to = typeof raw.to === 'string' ? raw.to : 'an unknown recipient';
      const subject = typeof raw.subject === 'string' ? raw.subject : '(no subject)';
      const body = typeof raw.body === 'string' ? raw.body : '';
      return {
        actionKind: 'send_email',
        summary: `Send an email to ${to} with the subject "${subject}"`,
        details: [`To: ${to}`, `Subject: ${subject}`, '', body.slice(0, 1200)].join('\n'),
        target: to,
      };
    },
    execute: async (invocation): Promise<ToolOutcome> => {
      const raw = (invocation.input ?? {}) as Record<string, unknown>;
      if (typeof raw.to !== 'string' || typeof raw.body !== 'string') {
        return { error: { code: 'invalid_input', message: 'to and body are required' } };
      }
      return {
        error: {
          code: 'email_not_configured',
          message:
            'No mail sender is wired yet, so nothing was sent. ' +
            'TODO(credentials): connect Gmail and send from this tool.',
        },
        urgency: 'urgent',
      };
    },
  };
}
