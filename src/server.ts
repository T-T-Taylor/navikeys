import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import type { AppContext } from './context.js';
import { openDb } from './db/index.js';
import { createLogger } from './logger.js';
import { FeedbackService } from './services/feedback.js';
import { InvoiceService } from './services/invoices.js';
import { Issuer } from './services/issuer.js';
import { KeyService } from './services/keys.js';
import {
  MockNavioWallet,
  RealNavioWallet,
  type NavioWallet,
} from './services/navio.js';
import { PricingService } from './services/pricing.js';
import { TokenBucket } from './services/ratelimit.js';
import { Reconciler } from './services/reconciler.js';
import {
  MockVeniceAdmin,
  HttpVeniceAdmin,
  type VeniceAdmin,
} from './services/venice.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const db = openDb(config.dbPath);

  const mockNavio = config.dryRun ? new MockNavioWallet() : undefined;
  const mockVenice = config.dryRun ? new MockVeniceAdmin() : undefined;
  const navio: NavioWallet =
    mockNavio ?? new RealNavioWallet(config, logger);
  const venice: VeniceAdmin =
    mockVenice ?? new HttpVeniceAdmin(config, logger);

  const pricing = new PricingService(db, {
    bufferBps: config.priceBufferBps,
    taxBps: config.priceTaxBps,
    cacheSeconds: config.priceCacheSeconds,
    staleSeconds: config.priceStaleSeconds,
    dryRun: config.dryRun,
    dryRunRate: config.dryRunNavUsd,
    timeoutMs: config.priceFetchTimeoutMs,
  });
  const invoices = new InvoiceService(db, pricing, navio, config, logger);
  const keys = new KeyService(db, venice, config, logger);
  const issuer = new Issuer(db, venice, config, logger);
  const reconciler = new Reconciler(
    db,
    venice,
    invoices,
    config,
    logger,
  );
  const limiter = new TokenBucket(5, 20);
  const feedback = new FeedbackService(config, logger);
  const feedbackLimiter = new TokenBucket(5, 20);

  await navio.init();
  await navio.watchSubaddresses(invoices.allSubaddresses());
  await navio.start(
    async (payment) => {
      invoices.applyPayment(payment);
    },
    async (height) => {
      invoices.refreshOpen(height);
    },
    async (outputs, height) => {
      invoices.reconcileOutputs(outputs, height);
    },
  );

  const ctx: AppContext = {
    config,
    db,
    logger,
    pricing,
    navio,
    venice,
    invoices,
    keys,
    issuer,
    reconciler,
    limiter,
    feedback,
    feedbackLimiter,
    mockNavio,
    mockVenice,
  };

  let app: FastifyInstance | null = null;
  let closing = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return;
    closing = true;
    logger.info({ signal }, 'shutting down');
    issuer.stop();
    reconciler.stop();
    try {
      await app?.close();
    } catch (error) {
      logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'error closing HTTP server',
      );
    }
    try {
      await navio.stop();
    } catch (error) {
      logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'error stopping Navio wallet',
      );
    }
    try {
      db.close();
    } catch {
      // already closed
    }
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.on('unhandledRejection', (reason) => {
    logger.error(
      { err: reason instanceof Error ? reason.message : String(reason) },
      'unhandled rejection',
    );
  });
  process.on('uncaughtException', (error) => {
    logger.fatal({ err: error.message }, 'uncaught exception');
    void shutdown('uncaughtException');
  });

  app = await buildApp(ctx);
  await app.listen({ host: config.bind, port: config.port });
  issuer.start();
  reconciler.start();

  // Warm the price cache so /healthz is meaningful immediately after startup.
  void pricing
    .getRate()
    .then((quote) => {
      logger.info(
        { navUsd: quote.navUsd, source: quote.source },
        'initial NAV rate loaded',
      );
    })
    .catch((error) => {
      logger.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'initial NAV rate fetch failed',
      );
    });

  logger.info(
    {
      mode: config.dryRun ? 'dry-run' : 'live',
      url: config.baseUrl,
      bind: config.bind,
      port: config.port,
      network: config.navioNetwork,
    },
    'navikeys started',
  );
  if (config.dryRun) {
    logger.info(
      'DRY RUN: create an invoice at /, then POST /dev/pay/<invoice-id>?confs=3',
    );
  }
}

main().catch((error) => {
  console.error(
    '[navikeys] startup failed:',
    error instanceof Error ? error.stack ?? error.message : error,
  );
  process.exit(1);
});
