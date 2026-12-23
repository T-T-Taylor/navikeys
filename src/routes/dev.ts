import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { isInvoiceId } from '../lib/ids.js';

export async function registerDevRoutes(
  app: FastifyInstance,
  ctx: AppContext,
): Promise<void> {
  const mockNavio = ctx.mockNavio;
  if (!ctx.config.dryRun || !mockNavio) return;

  app.post('/dev/pay/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!isInvoiceId(id)) return reply.code(404).send({ error: 'not_found' });
    const invoice = ctx.invoices.get(id);
    if (!invoice) return reply.code(404).send({ error: 'not_found' });
    if (!['AWAITING', 'PARTIAL', 'CONFIRMING'].includes(invoice.status)) {
      return reply.code(409).send({
        error: 'not_payable',
        status: ctx.invoices.publicStatus(invoice),
      });
    }

    const query = request.query as { confs?: string; sats?: string };
    const confirmations = Math.max(
      0,
      Math.min(
        100,
        Number.parseInt(query.confs ?? String(ctx.config.dryRunConfirmations), 10) ||
          0,
      ),
    );
    const remaining = Math.max(0, invoice.nav_sats - invoice.received_sats);
    const amountSats = query.sats
      ? Number.parseInt(query.sats, 10)
      : remaining;
    if (!Number.isSafeInteger(amountSats) || amountSats <= 0) {
      return reply.code(400).send({ error: 'invalid_amount' });
    }

    mockNavio.simulatePayment(invoice, amountSats, confirmations);
    const updated = ctx.invoices.get(id);
    return reply.send({
      ok: true,
      status: updated ? ctx.invoices.publicStatus(updated) : null,
    });
  });

  app.post('/dev/tip', async (request, reply) => {
    const query = request.query as { blocks?: string };
    const blocks = Math.max(
      1,
      Math.min(1000, Number.parseInt(query.blocks ?? '1', 10) || 1),
    );
    const height = mockNavio.advanceTip(blocks);
    return reply.send({ ok: true, height });
  });

  app.post('/dev/usage/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!ctx.mockVenice) {
      return reply.code(404).send({ error: 'not_found' });
    }
    const key = ctx.keys.getKey(id);
    if (!key) return reply.code(404).send({ error: 'not_found' });
    const query = request.query as { usd?: string };
    const usageUsd = Number.parseFloat(query.usd ?? '0');
    if (!Number.isFinite(usageUsd) || usageUsd < 0) {
      return reply.code(400).send({ error: 'invalid_usage' });
    }
    ctx.mockVenice.setUsage(key.venice_key_id, usageUsd);
    await ctx.reconciler.tick();
    return reply.send({ ok: true, usageUsd });
  });
}
