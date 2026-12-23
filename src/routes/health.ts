import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';

function tokenMatches(expected: string, supplied: string | undefined): boolean {
  if (!supplied) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(supplied, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export async function registerHealthRoutes(
  app: FastifyInstance,
  ctx: AppContext,
): Promise<void> {
  app.get('/healthz', async (request, reply) => {
    let dbOk = true;
    try {
      ctx.db.prepare('SELECT 1').get();
    } catch {
      dbOk = false;
    }
    const price = ctx.pricing.status();
    const navio = ctx.navio.health();
    const ok = dbOk && (ctx.config.dryRun || (navio.ready && !price.stale));

    const body: Record<string, unknown> = {
      ok,
      mode: ctx.config.dryRun ? 'dry-run' : 'live',
      version: ctx.config.version,
    };

    const auth = request.headers.authorization;
    const supplied =
      typeof auth === 'string' && auth.startsWith('Bearer ')
        ? auth.slice('Bearer '.length).trim()
        : undefined;
    const detailed =
      ctx.config.healthToken !== null &&
      tokenMatches(ctx.config.healthToken, supplied);

    if (detailed) {
      body.db = dbOk;
      if (dbOk) {
        body.price = price;
        body.navio = navio;
        body.openInvoices = ctx.invoices.openCount();
        body.activeKeys = ctx.invoices.activeKeyCount();
        body.outstandingUsd = (ctx.invoices.outstandingCents() / 100).toFixed(2);
      }
    }

    return reply
      .code(ok ? 200 : 503)
      .header('cache-control', 'no-store')
      .send(body);
  });
}
