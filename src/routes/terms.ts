import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { renderPrivacy, renderTerms } from '../views/terms.js';

export async function registerDocumentRoutes(
  app: FastifyInstance,
  ctx: AppContext,
): Promise<void> {
  app.get('/terms', async (_request, reply) =>
    reply
      .type('text/html; charset=utf-8')
      .send(renderTerms(ctx.config)),
  );
  app.get('/privacy', async (_request, reply) =>
    reply
      .type('text/html; charset=utf-8')
      .send(renderPrivacy(ctx.config)),
  );
}
