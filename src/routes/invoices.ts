import type { FastifyInstance, FastifyReply } from 'fastify';
import QRCode from 'qrcode';
import type { AppContext } from '../context.js';
import type { InvoiceRow } from '../types.js';
import { isInvoiceId } from '../lib/ids.js';
import { formatUsd } from '../lib/time.js';
import { KeyError } from '../services/keys.js';
import { TopUpError } from '../services/invoices.js';
import { PriceUnavailableError } from '../services/pricing.js';
import {
  renderInvoice,
  renderKeyReveal,
  renderTopUp,
} from '../views/invoice.js';
import { renderError } from '../views/error.js';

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

async function invoicePage(
  ctx: AppContext,
  invoice: InvoiceRow,
  error: string | null,
): Promise<string> {
  const status = ctx.invoices.publicStatus(invoice);
  const qrSvg = ['awaiting_payment', 'partial'].includes(status.status)
    ? await QRCode.toString(invoice.address, {
        type: 'svg',
        margin: 1,
        width: 232,
        errorCorrectionLevel: 'M',
      })
    : '';
  const key = ctx.keys.getKey(invoice.id);
  const isTopUp = invoice.kind === 'topup';
  const topUpTargetKey =
    isTopUp && invoice.target_api_key_id
      ? ctx.keys.getKeyById(invoice.target_api_key_id)
      : undefined;
  let topUpTargetInvoiceId: string | null = null;
  if (topUpTargetKey) {
    const targetInvoice = ctx.invoices.get(topUpTargetKey.invoice_id);
    // A shared top-up link must not leak the original invoice link while its
    // key secret can still be revealed.
    if (targetInvoice && targetInvoice.status !== 'READY') {
      topUpTargetInvoiceId = targetInvoice.id;
    }
  }
  const canTopUp = isTopUp
    ? false
    : ctx.invoices.topUpEligibility(invoice).eligible;
  return renderInvoice({
    config: ctx.config,
    invoice,
    status,
    qrSvg,
    key,
    canReissue: ctx.keys.canReissue(invoice),
    canTopUp,
    topUpTargetInvoiceId,
    topUpTargetKey,
    error,
  });
}

async function topUpPage(
  ctx: AppContext,
  invoice: InvoiceRow,
  error: string | null,
  statusCode = 200,
): Promise<{ statusCode: number; html: string }> {
  const eligibility = ctx.invoices.topUpEligibility(invoice);
  if (!eligibility.eligible || !eligibility.key) {
    return {
      statusCode: 409,
      html: await invoicePage(
        ctx,
        invoice,
        error ?? eligibility.reason ?? 'This key is not eligible for a top-up.',
      ),
    };
  }
  await ctx.pricing.getRate().catch(() => undefined);
  const rate = ctx.pricing.status();
  const rateAvailable = rate.navUsd !== null && !rate.stale;
  const html = renderTopUp({
    config: ctx.config,
    invoice,
    key: eligibility.key,
    pausedReason: ctx.invoices.topUpPausedReason(),
    rateAvailable,
    error,
  });
  return { statusCode, html };
}

function notFound(ctx: AppContext, reply: FastifyReply) {
  return reply.code(404).type('text/html; charset=utf-8').send(
    renderError({
      config: ctx.config,
      statusCode: 404,
      title: 'Invoice not found',
      message: 'Check the link, or create a new invoice.',
    }),
  );
}

export async function registerInvoiceRoutes(
  app: FastifyInstance,
  ctx: AppContext,
): Promise<void> {
  app.get('/i/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!isInvoiceId(id)) return notFound(ctx, reply);
    const invoice = ctx.invoices.get(id);
    if (!invoice) return notFound(ctx, reply);
    const html = await invoicePage(ctx, invoice, null);
    return reply.type('text/html; charset=utf-8').send(html);
  });

  app.get('/i/:id/status', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!isInvoiceId(id)) return reply.code(404).send({ error: 'not_found' });
    const invoice = ctx.invoices.get(id);
    if (!invoice) return reply.code(404).send({ error: 'not_found' });
    return reply
      .header('cache-control', 'no-store')
      .send(ctx.invoices.publicStatus(invoice));
  });

  app.post('/i/:id/reveal', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!isInvoiceId(id)) return notFound(ctx, reply);
    try {
      const result = ctx.keys.reveal(id);
      return reply
        .header('cache-control', 'no-store')
        .type('text/html; charset=utf-8')
        .send(
          renderKeyReveal({
            config: ctx.config,
            invoice: result.invoice,
            key: result.key,
            secret: result.secret,
          }),
        );
    } catch (error) {
      if (error instanceof KeyError) {
        const invoice = ctx.invoices.get(id);
        if (!invoice) return notFound(ctx, reply);
        const html = await invoicePage(ctx, invoice, error.message);
        return reply
          .code(error.statusCode)
          .type('text/html; charset=utf-8')
          .send(html);
      }
      ctx.logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        'key reveal failed',
      );
      return reply.code(500).type('text/html; charset=utf-8').send(
        renderError({
          config: ctx.config,
          statusCode: 500,
          title: 'Could not reveal the key',
          message: 'The invoice exists, but the key could not be decrypted. Contact the operator with the invoice ID.',
        }),
      );
    }
  });

  app.post('/i/:id/reissue', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!isInvoiceId(id)) return notFound(ctx, reply);
    try {
      await ctx.keys.reissue(id);
      return reply.code(303).redirect(`/i/${id}`);
    } catch (error) {
      if (error instanceof KeyError) {
        const invoice = ctx.invoices.get(id);
        if (!invoice) return notFound(ctx, reply);
        const html = await invoicePage(ctx, invoice, error.message);
        return reply
          .code(error.statusCode)
          .type('text/html; charset=utf-8')
          .send(html);
      }
      ctx.logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        'key reissue failed',
      );
      return reply.code(500).type('text/html; charset=utf-8').send(
        renderError({
          config: ctx.config,
          statusCode: 500,
          title: 'Could not reissue the key',
          message: 'No change was made if the old key could not be replaced safely. Contact the operator with the invoice ID.',
        }),
      );
    }
  });

  app.get('/i/:id/topup', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!isInvoiceId(id)) return notFound(ctx, reply);
    const invoice = ctx.invoices.get(id);
    if (!invoice) return notFound(ctx, reply);
    const result = await topUpPage(ctx, invoice, null);
    return reply
      .code(result.statusCode)
      .type('text/html; charset=utf-8')
      .send(result.html);
  });

  app.post('/i/:id/topup', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!isInvoiceId(id)) return notFound(ctx, reply);
    const invoice = ctx.invoices.get(id);
    if (!invoice) return notFound(ctx, reply);

    if (!ctx.limiter.tryTake()) {
      const result = await topUpPage(
        ctx,
        invoice,
        'Too many invoices are being created right now. Wait a minute and try again.',
        429,
      );
      return reply
        .code(result.statusCode)
        .type('text/html; charset=utf-8')
        .send(result.html);
    }

    const body = request.body as Record<string, unknown> | undefined;
    const usdCents = parseUsdCents(body);
    if (
      usdCents === null ||
      usdCents < ctx.config.minUsdCents ||
      usdCents > ctx.config.maxUsdCents
    ) {
      const result = await topUpPage(
        ctx,
        invoice,
        `Enter a top-up amount between ${formatUsd(ctx.config.minUsdCents)} and ${formatUsd(ctx.config.maxUsdCents)}.`,
        400,
      );
      return reply
        .code(result.statusCode)
        .type('text/html; charset=utf-8')
        .send(result.html);
    }

    const paused = ctx.invoices.topUpPausedReason();
    if (paused) {
      const result = await topUpPage(ctx, invoice, paused, 503);
      return reply
        .code(result.statusCode)
        .type('text/html; charset=utf-8')
        .send(result.html);
    }

    try {
      const topUp = await ctx.invoices.createTopUp(id, usdCents);
      return reply.code(303).redirect(`/i/${topUp.id}`);
    } catch (error) {
      if (error instanceof TopUpError) {
        if (error.statusCode === 404) return notFound(ctx, reply);
        const result = await topUpPage(ctx, invoice, error.message, error.statusCode);
        return reply
          .code(result.statusCode)
          .type('text/html; charset=utf-8')
          .send(result.html);
      }
      if (error instanceof PriceUnavailableError) {
        const result = await topUpPage(ctx, invoice, error.message, 503);
        return reply
          .code(result.statusCode)
          .type('text/html; charset=utf-8')
          .send(result.html);
      }
      ctx.logger.error(
        { err: error instanceof Error ? error.message : String(error) },
        'top-up invoice creation failed',
      );
      return reply.code(500).type('text/html; charset=utf-8').send(
        renderError({
          config: ctx.config,
          statusCode: 500,
          title: 'Could not create the top-up invoice',
          message: 'Try again shortly. Contact the operator with the original invoice ID if the problem continues.',
        }),
      );
    }
  });
}
