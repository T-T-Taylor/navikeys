import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { isInvoiceId } from '../lib/ids.js';
import { renderTopUpGuide } from '../views/topup.js';

function parseInvoiceInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/\/i\/([a-z2-7]{26})(?:[/?#]|$)/);
  const candidate = match?.[1] ?? trimmed;
  return isInvoiceId(candidate) ? candidate : null;
}

export async function registerTopUpGuideRoutes(
  app: FastifyInstance,
  ctx: AppContext,
): Promise<void> {
  app.get('/topup', async (request, reply) => {
    const query = request.query as { invoice?: unknown } | undefined;
    const raw = query?.invoice;
    if (raw === undefined || raw === '') {
      return reply
        .type('text/html; charset=utf-8')
        .send(renderTopUpGuide({ config: ctx.config, error: null, invoice: '' }));
    }
    const input = typeof raw === 'string' ? raw : '';
    const id = parseInvoiceInput(input);
    if (!id) {
      return reply
        .code(400)
        .type('text/html; charset=utf-8')
        .send(
          renderTopUpGuide({
            config: ctx.config,
            error:
              'That does not look like an invoice link or invoice ID. Paste the link you saved when you bought the key, or its 26-character invoice ID.',
            invoice: input,
          }),
        );
    }
    return reply.redirect(`/i/${id}`);
  });
}
