import type { Config } from './config.js';
import type { Db } from './db/index.js';
import type { Logger } from './logger.js';
import type { FeedbackService } from './services/feedback.js';
import type { InvoiceService } from './services/invoices.js';
import type { Issuer } from './services/issuer.js';
import type { KeyService } from './services/keys.js';
import type {
  MockNavioWallet,
  NavioWallet,
} from './services/navio.js';
import type { PricingService } from './services/pricing.js';
import type { TokenBucket } from './services/ratelimit.js';
import type { Reconciler } from './services/reconciler.js';
import type {
  MockVeniceAdmin,
  VeniceAdmin,
} from './services/venice.js';

export interface AppContext {
  config: Config;
  db: Db;
  logger: Logger;
  pricing: PricingService;
  navio: NavioWallet;
  venice: VeniceAdmin;
  invoices: InvoiceService;
  keys: KeyService;
  issuer: Issuer;
  reconciler: Reconciler;
  limiter: TokenBucket;
  feedback: FeedbackService;
  feedbackLimiter: TokenBucket;
  mockNavio?: MockNavioWallet;
  mockVenice?: MockVeniceAdmin;
}
