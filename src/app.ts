import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import formbody from '@fastify/formbody';
import Fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyError,
  type FastifyInstance,
} from 'fastify';
import type { AppContext } from './context.js';
import { registerDevRoutes } from './routes/dev.js';
import { registerFeedbackRoutes } from './routes/feedback.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerHomeRoutes } from './routes/home.js';
import { registerInvoiceRoutes } from './routes/invoices.js';
import { registerDocumentRoutes } from './routes/terms.js';
import { registerTopUpGuideRoutes } from './routes/topup.js';
import { renderError } from './views/error.js';

const CSP = [
  "default-src 'none'",
  "style-src 'self'",
  "script-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join('; ');

function readPublic(ctx: AppContext, name: string, fallback: string): string {
  const path = join(ctx.config.publicDir, name);
  if (!existsSync(path)) {
    ctx.logger.warn({ path }, 'public asset is missing');
    return fallback;
  }
  return readFileSync(path, 'utf8');
}

export async function buildApp(ctx: AppContext): Promise<FastifyInstance> {
  const app = Fastify({
    // Fastify's logger contract is narrower than pino's; the instance is compatible.
    loggerInstance: ctx.logger as unknown as FastifyBaseLogger,
    logController: new LogController({ disableRequestLogging: true }),
    // Feedback messages may be up to 4000 characters and form encoding can
    // expand newlines/non-ASCII bytes beyond 4096.
    bodyLimit: 32_768,
    trustProxy: false,
    requestTimeout: 30_000,
  });

  await app.register(formbody);

  app.addHook('onRequest', async (request, reply) => {
    if (request.method === 'GET' || request.method === 'HEAD') return;
    const fetchSite = request.headers['sec-fetch-site'];
    if (
      typeof fetchSite === 'string' &&
      fetchSite !== 'same-origin' &&
      fetchSite !== 'none'
    ) {
      return reply.code(403).type('text/html; charset=utf-8').send(
        renderError({
          config: ctx.config,
          statusCode: 403,
          title: 'Cross-site request blocked',
          message: 'Open the storefront directly and try again.',
        }),
      );
    }
    const origin = request.headers.origin;
    if (typeof origin === 'string') {
      // Our no-referrer policy makes browsers send Origin: null on
      // same-origin form POSTs. Sec-Fetch-Site is browser-controlled and
      // cannot be forged cross-site, so accept that pair specifically.
      const nullOriginSameOrigin =
        origin === 'null' && fetchSite === 'same-origin';
      if (!nullOriginSameOrigin) {
        let originHost: string | null = null;
        try {
          originHost = new URL(origin).host;
        } catch {
          originHost = null;
        }
        if (!originHost || originHost !== request.headers.host) {
          return reply.code(403).type('text/html; charset=utf-8').send(
            renderError({
              config: ctx.config,
              statusCode: 403,
              title: 'Cross-site request blocked',
              message: 'Open the storefront directly and try again.',
            }),
          );
        }
      }
    }
  });

  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('content-security-policy', CSP);
    reply.header('permissions-policy', 'camera=(), microphone=(), geolocation=()');
    reply.header('cross-origin-opener-policy', 'same-origin');
    reply.header('cross-origin-resource-policy', 'same-origin');
    if (!reply.getHeader('cache-control')) {
      reply.header('cache-control', 'no-store');
    }
    return payload;
  });

  const css = readPublic(
    ctx,
    'style.css',
    'body{font-family:system-ui,sans-serif;max-width:900px;margin:2rem auto;padding:0 1rem}',
  );
  const js = readPublic(ctx, 'app.js', '');

  app.get('/style.css', async (_request, reply) =>
    reply
      .header('cache-control', 'public, max-age=3600')
      .type('text/css; charset=utf-8')
      .send(css),
  );
  app.get('/app.js', async (_request, reply) =>
    reply
      .header('cache-control', 'public, max-age=3600')
      .type('text/javascript; charset=utf-8')
      .send(js),
  );
  app.get('/robots.txt', async (_request, reply) =>
    reply
      .header('cache-control', 'public, max-age=86400')
      .type('text/plain; charset=utf-8')
      .send('User-agent: *\nDisallow: /\n'),
  );
  app.get('/favicon.ico', async (_request, reply) => reply.code(204).send());

  await registerHomeRoutes(app, ctx);
  await registerInvoiceRoutes(app, ctx);
  await registerTopUpGuideRoutes(app, ctx);
  await registerDocumentRoutes(app, ctx);
  await registerFeedbackRoutes(app, ctx);
  await registerHealthRoutes(app, ctx);
  await registerDevRoutes(app, ctx);

  app.setNotFoundHandler((_request, reply) =>
    reply.code(404).type('text/html; charset=utf-8').send(
      renderError({
        config: ctx.config,
        statusCode: 404,
        title: 'Not found',
        message: 'That page does not exist.',
      }),
    ),
  );

  app.setErrorHandler((error: FastifyError, request, reply) => {
    const status =
      typeof error.statusCode === 'number' ? error.statusCode : 500;
    ctx.logger.error(
      { err: error.message, method: request.method, status },
      'request failed',
    );
    if (reply.sent) return;
    const message =
      status >= 500
        ? 'Something went wrong on the server. Try again shortly.'
        : error.message;
    void reply
      .code(status)
      .type('text/html; charset=utf-8')
      .send(
        renderError({
          config: ctx.config,
          statusCode: status,
          title: status >= 500 ? 'Server error' : 'Request failed',
          message,
        }),
      );
  });

  return app;
}
