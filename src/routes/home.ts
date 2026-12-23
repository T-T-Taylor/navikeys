import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { PriceUnavailableError } from '../services/pricing.js';
import { renderHome } from '../views/home.js';

function parseUsdCents(body: Record<string, unknown> | undefined): number | null {
  if (!body) return null;
  const centsRaw = body.usd_cents;
  if (centsRaw !== undefined) {
    const value = Array.isArray(centsRaw) ? centsRaw[0] : centsRaw;
    const parsed = Number.parseInt(String(value), 10);
    return Number.isInteger(parsed) ? parsed : null;
  }
  const dollarsRaw = body.usd;
  const value = Array.isArray(dollarsRaw) ? dollarsRaw[0] : dollarsRaw;
  const parsed = Number.parseFloat(String(value));
  if (!Number.isFinite(parsed)) return null;
  return Math.round(parsed * 100);
}

async function page(
  ctx: AppContext,
  error: string | null,
): Promise<{ html: string; paused: string | null }> {
  await ctx.pricing.getRate().catch(() => undefined);
  return {
    html: renderHome({
      config: ctx.config,
      rate: ctx.pricing.status(),
      pausedReason: ctx.invoices.salesPausedReason(),
      error,
    }),
    paused: ctx.invoices.salesPausedReason(),
  };
}

export async function registerHomeRoutes(
  app: FastifyInstance,
  ctx: AppContext,
): Promise<void> {
  app.get('/', async (_request, reply) => {
    const { html } = await page(ctx, null);
    return reply.type('text/html; charset=utf-8').send(html);
  });

  app.post('/invoices', async (request, reply) => {
    if (!ctx.limiter.tryTake()) {
      const { html } = await page(
        ctx,
        'Too many invoices are being created right now. Wait a minute and try again.',
      );
      return reply.code(429).type('text/html; charset=utf-8').send(html);
    }

    const body = request.body as Record<string, unknown> | undefined;
    const usdCents = parseUsdCents(body);
    if (
      usdCents === null ||
      usdCents < ctx.config.minUsdCents ||
      usdCents > ctx.config.maxUsdCents
    ) {
      const { html } = await page(
        ctx,
        `Enter an amount between $${(ctx.config.minUsdCents / 100).toFixed(2)} and $${(ctx.config.maxUsdCents / 100).toFixed(2)}.`,
      );
      return reply.code(400).type('text/html; charset=utf-8').send(html);
    }

    const paused = ctx.invoices.salesPausedReason();
    if (paused) {
      const { html } = await page(ctx, paused);
      return reply.code(503).type('text/html; charset=utf-8').send(html);
    }

    try {
      const invoice = await ctx.invoices.create(usdCents);
      return reply.code(303).redirect(`/i/${invoice.id}`);
    } catch (error) {
      const message =
        error instanceof PriceUnavailableError
          ? error.message
          : 'Could not create the invoice. Try again shortly.';
      ctx.logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        'invoice creation failed',
      );
      const { html } = await page(ctx, message);
      return reply
        .code(error instanceof PriceUnavailableError ? 503 : 500)
        .type('text/html; charset=utf-8')
        .send(html);
    }
  });
}
