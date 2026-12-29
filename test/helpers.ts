import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import type { Config } from '../src/config.js';
import { openDb, type Db } from '../src/db/index.js';
import { createLogger, type Logger } from '../src/logger.js';
import { FeedbackService } from '../src/services/feedback.js';
import { InvoiceService } from '../src/services/invoices.js';
import { Issuer } from '../src/services/issuer.js';
import { KeyService } from '../src/services/keys.js';
import { MockNavioWallet } from '../src/services/navio.js';
import { PricingService } from '../src/services/pricing.js';
import { TokenBucket } from '../src/services/ratelimit.js';
import { Reconciler } from '../src/services/reconciler.js';
import { MockVeniceAdmin } from '../src/services/venice.js';

export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    nodeEnv: 'test',
    port: 3000,
    bind: '127.0.0.1',
    baseUrl: 'http://localhost:3000',
    logLevel: 'silent',
    healthToken: null,
    dbPath: ':memory:',
    navioWalletDbPath: ':memory:',
    masterKey: randomBytes(32),
    dryRun: true,
    dryRunNavUsd: 0.05,
    dryRunConfirmations: 3,
    navioAuditKey: null,
    navioElectrum: null,
    navioNetwork: 'mainnet',
    navioCreationHeight: 0,
    veniceAdminKey: null,
    veniceApiBase: 'https://api.venice.ai/api/v1',
    priceBufferBps: 800,
    priceTaxBps: 7.5,
    priceCacheSeconds: 60,
    priceStaleSeconds: 600,
    priceFetchTimeoutMs: 5000,
    minUsdCents: 1000,
    maxUsdCents: 5000,
    minConfirmations: 3,
    largePaymentUsdCents: 2000,
    largeConfirmations: 6,
    paymentDeadlineMs: 30 * 60_000,
    keyTtlDays: 365,
    secretRetentionDays: 7,
    reissueLimit: 1,
    issueMaxAttempts: 3,
    maxOpenInvoices: 200,
    maxOutstandingUsdCents: 5000,
    maxActiveKeys: 450,
    issuerIntervalMs: 1000,
    reconcileIntervalMs: 60_000,
    contact: 'test@example.invalid',
    feedbackUrl: null,
    feedbackToken: null,
    feedbackTimeoutMs: 10_000,
    publicDir: resolve(process.cwd(), 'public'),
    version: 'test',
    ...overrides,
  };
}

export interface Harness {
  config: Config;
  db: Db;
  logger: Logger;
  pricing: PricingService;
  mockNavio: MockNavioWallet;
  mockVenice: MockVeniceAdmin;
  invoices: InvoiceService;
  keys: KeyService;
  issuer: Issuer;
  reconciler: Reconciler;
  limiter: TokenBucket;
  feedback: FeedbackService;
  feedbackLimiter: TokenBucket;
  close(): void;
}

export async function createHarness(
  overrides: Partial<Config> = {},
): Promise<Harness> {
  const config = testConfig(overrides);
  const db = openDb(':memory:');
  const logger = createLogger('silent');
  const mockNavio = new MockNavioWallet();
  const mockVenice = new MockVeniceAdmin();
  const pricing = new PricingService(db, {
    bufferBps: config.priceBufferBps,
    taxBps: config.priceTaxBps,
    cacheSeconds: config.priceCacheSeconds,
    staleSeconds: config.priceStaleSeconds,
    dryRun: true,
    dryRunRate: config.dryRunNavUsd,
    now: () => Date.now(),
  });
  const invoices = new InvoiceService(
    db,
    pricing,
    mockNavio,
    config,
    logger,
  );
  const keys = new KeyService(db, mockVenice, config, logger);
  const issuer = new Issuer(db, mockVenice, config, logger);
  const reconciler = new Reconciler(
    db,
    mockVenice,
    invoices,
    config,
    logger,
  );
  const limiter = new TokenBucket(1000, 1000);
  const feedback = new FeedbackService(config, logger);
  const feedbackLimiter = new TokenBucket(1000, 1000);

  await mockNavio.start(
    (payment) => {
      invoices.applyPayment(payment);
    },
    (height) => {
      invoices.refreshOpen(height);
    },
    (outputs, height) => {
      invoices.reconcileOutputs(outputs, height);
    },
  );

  return {
    config,
    db,
    logger,
    pricing,
    mockNavio,
    mockVenice,
    invoices,
    keys,
    issuer,
    reconciler,
    limiter,
    feedback,
    feedbackLimiter,
    close() {
      db.close();
    },
  };
}
