import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { renderFeedback } from '../views/feedback.js';

function field(body: Record<string, unknown> | undefined, key: string): string {
  if (!body) return '';
  const raw = body[key];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value === undefined || value === null ? '' : String(value);
}

export async function registerFeedbackRoutes(
  app: FastifyInstance,
  ctx: AppContext,
): Promise<void> {
  app.get('/feedback', async (request, reply) => {
    const query = request.query as Record<string, unknown> | undefined;
    return reply.type('text/html; charset=utf-8').send(
      renderFeedback({
        config: ctx.config,
        enabled: ctx.feedback.enabled,
        sent: query?.sent === '1',
        error: null,
        message: '',
        contact: '',
      }),
    );
  });

  app.post('/feedback', async (request, reply) => {
    if (!ctx.feedback.enabled) {
      return reply.code(503).type('text/html; charset=utf-8').send(
        renderFeedback({
          config: ctx.config,
          enabled: false,
          sent: false,
          error: 'Feedback is not available right now.',
          message: '',
          contact: '',
        }),
      );
    }

    if (!ctx.feedbackLimiter.tryTake()) {
      return reply.code(429).type('text/html; charset=utf-8').send(
        renderFeedback({
          config: ctx.config,
          enabled: true,
          sent: false,
          error: 'Too many messages right now. Wait a few minutes and try again.',
          message: '',
          contact: '',
        }),
      );
    }

    const body = request.body as Record<string, unknown> | undefined;
    if (field(body, 'website').trim() !== '') {
      // Honeypot filled: pretend success without forwarding.
      return reply.code(303).redirect('/feedback?sent=1');
    }

    const message = field(body, 'message').trim();
    const contact = field(body, 'contact').trim();
    if (message.length < 1 || message.length > 4000) {
      return reply.code(400).type('text/html; charset=utf-8').send(
        renderFeedback({
          config: ctx.config,
          enabled: true,
          sent: false,
          error: 'Enter a message (up to 4000 characters).',
          message: message.slice(0, 4000),
          contact: contact.slice(0, 200),
        }),
      );
    }
    if (contact.length > 200) {
      return reply.code(400).type('text/html; charset=utf-8').send(
        renderFeedback({
          config: ctx.config,
          enabled: true,
          sent: false,
          error: 'Reply contact must be 200 characters or fewer.',
          message: message.slice(0, 4000),
          contact: contact.slice(0, 200),
        }),
      );
    }

    try {
      await ctx.feedback.send({ message, contact: contact || null });
      return reply.code(303).redirect('/feedback?sent=1');
    } catch (error) {
      ctx.logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'feedback forwarding failed',
      );
      return reply.code(503).type('text/html; charset=utf-8').send(
        renderFeedback({
          config: ctx.config,
          enabled: true,
          sent: false,
          error: 'Could not send feedback right now. Try again shortly.',
          message,
          contact,
        }),
      );
    }
  });
}
