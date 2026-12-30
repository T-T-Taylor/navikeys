import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { loadEnvFile } from 'node:process';
import { z } from 'zod';
import { parseMasterKey } from './lib/crypto.js';

try {
  loadEnvFile();
} catch {
  // No .env file in this working directory; environment variables still work.
}

const boolish = (defaultValue: boolean) =>
  z.preprocess((value) => {
    if (value === undefined || value === '') return defaultValue;
    if (typeof value === 'boolean') return value;
    return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
  }, z.boolean());

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  BIND: z.string().min(1).default('127.0.0.1'),
  BASE_URL: z.string().min(1).default('http://localhost:3000'),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),
  // Optional bearer token that unlocks detailed /healthz metrics.
  HEALTH_TOKEN: z.string().optional(),

  DB_PATH: z.string().min(1).default('./data/navikeys.db'),
  MASTER_KEY: z.string().optional(),

  DRY_RUN: boolish(false),
  DRY_RUN_NAV_USD: z.coerce.number().positive().default(0.045),
  DRY_RUN_CONFIRMATIONS: z.coerce.number().int().min(0).default(3),

  NAVIO_AUDIT_KEY: z.string().optional(),
  NAVIO_ELECTRUM_URL: z.string().optional(),
  NAVIO_NETWORK: z
    .enum(['mainnet', 'testnet', 'signet', 'regtest'])
    .default('mainnet'),
  NAVIO_WALLET_DB_PATH: z.string().min(1).default('./data/navio-wallet.db'),
  NAVIO_CREATION_HEIGHT: z.coerce.number().int().min(0).default(0),

  VENICE_ADMIN_KEY: z.string().optional(),
  VENICE_API_BASE: z.string().url().default('https://api.venice.ai/api/v1'),

  PRICE_BUFFER_BPS: z.coerce.number().int().min(0).max(5000).default(800),
  // 7.5 bps = 0.075%, matching Venice's tax so it is passed through.
  PRICE_TAX_BPS: z.coerce.number().min(0).max(5000).default(7.5),
  PRICE_CACHE_SECONDS: z.coerce.number().int().min(10).default(60),
  PRICE_STALE_SECONDS: z.coerce.number().int().min(30).default(600),
  // Hyperliquid request timeout. Raise for Tor egress (latency is higher).
  PRICE_FETCH_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1000)
    .max(60_000)
    .default(5000),

  MIN_USD_CENTS: z.coerce.number().int().min(1).default(1000),
  MAX_USD_CENTS: z.coerce.number().int().min(1).default(5000),
  MIN_CONFIRMATIONS: z.coerce.number().int().min(1).max(100).default(3),
  LARGE_PAYMENT_USD_CENTS: z.coerce.number().int().min(0).default(2000),
  LARGE_CONFIRMATIONS: z.coerce.number().int().min(1).max(100).default(6),
  // 0.5 hours = 30 minutes, the usual crypto checkout window.
  PAYMENT_DEADLINE_HOURS: z.coerce.number().min(0.1).default(0.5),

  KEY_TTL_DAYS: z.coerce.number().int().min(1).default(365),
  SECRET_RETENTION_DAYS: z.coerce.number().int().min(1).default(7),
  REISSUE_LIMIT: z.coerce.number().int().min(0).default(1),
  ISSUE_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(10),

  MAX_OPEN_INVOICES: z.coerce.number().int().min(1).default(200),
  MAX_OUTSTANDING_USD_CENTS: z.coerce.number().int().min(0).default(5000),
  MAX_ACTIVE_KEYS: z.coerce.number().int().min(1).default(450),

  // Venice allows 20 key creations per minute. Leave headroom for retries.
  ISSUER_INTERVAL_MS: z.coerce.number().int().min(500).default(4000),
  RECONCILE_INTERVAL_MS: z.coerce.number().int().min(10_000).default(900_000),

  CONTACT: z.string().default(''),
  // Optional feedback relay (POST JSON with Bearer token, via Tor in prod).
  FEEDBACK_URL: z.string().default(''),
  FEEDBACK_TOKEN: z.string().default(''),
  FEEDBACK_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1000)
    .max(60_000)
    .default(10_000),
});

export type ElectrumConfig = {
  host: string;
  port: number;
  ssl: boolean;
};

export interface Config {
  nodeEnv: 'development' | 'production' | 'test';
  port: number;
  bind: string;
  baseUrl: string;
  logLevel: string;
  healthToken: string | null;
  dbPath: string;
  navioWalletDbPath: string;
  masterKey: Buffer;
  dryRun: boolean;
  dryRunNavUsd: number;
  dryRunConfirmations: number;
  navioAuditKey: string | null;
  navioElectrum: ElectrumConfig | null;
  navioNetwork: 'mainnet' | 'testnet' | 'signet' | 'regtest';
  navioCreationHeight: number;
  veniceAdminKey: string | null;
  veniceApiBase: string;
  priceBufferBps: number;
  priceTaxBps: number;
  priceCacheSeconds: number;
  priceStaleSeconds: number;
  priceFetchTimeoutMs: number;
  minUsdCents: number;
  maxUsdCents: number;
  minConfirmations: number;
  largePaymentUsdCents: number;
  largeConfirmations: number;
  paymentDeadlineMs: number;
  keyTtlDays: number;
  secretRetentionDays: number;
  reissueLimit: number;
  issueMaxAttempts: number;
  maxOpenInvoices: number;
  maxOutstandingUsdCents: number;
  maxActiveKeys: number;
  issuerIntervalMs: number;
  reconcileIntervalMs: number;
  contact: string;
  feedbackUrl: string | null;
  feedbackToken: string | null;
  feedbackTimeoutMs: number;
  publicDir: string;
  version: string;
}

export function parseElectrumUrl(raw: string): ElectrumConfig {
  let value = raw.trim();
  if (!value.includes('://')) value = `wss://${value}`;
  const url = new URL(value);
  const protocol = url.protocol.toLowerCase();
  if (protocol === 'tcp:' || protocol === 'ssl:' || protocol === 'tls:') {
    throw new Error(
      'NAVIO_ELECTRUM_URL must be a WebSocket endpoint (ws:// or wss://). ' +
        'The Navio SDK speaks WebSocket; raw Electrum TCP/SSL ports will not work.',
    );
  }
  if (protocol !== 'ws:' && protocol !== 'wss:') {
    throw new Error(`Invalid NAVIO_ELECTRUM_URL protocol: ${raw}`);
  }
  const ssl = protocol === 'wss:';
  // Mainnet ElectrumX defaults are 50003 (ws) and 50004 (wss).
  const port = url.port
    ? Number.parseInt(url.port, 10)
    : ssl
      ? 50004
      : 50003;
  if (!url.hostname || !Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid NAVIO_ELECTRUM_URL: ${raw}`);
  }
  return { host: url.hostname, port, ssl };
}

export function loadConfig(): Config {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid configuration: ${issues}`);
  }
  const env = parsed.data;
  const dryRun = env.DRY_RUN;

  const missing: string[] = [];
  if (!env.MASTER_KEY) missing.push('MASTER_KEY');
  if (!dryRun) {
    if (!env.NAVIO_AUDIT_KEY) missing.push('NAVIO_AUDIT_KEY');
    if (!env.NAVIO_ELECTRUM_URL) missing.push('NAVIO_ELECTRUM_URL');
    if (!env.VENICE_ADMIN_KEY) missing.push('VENICE_ADMIN_KEY');
  }
  if (missing.length > 0) {
    throw new Error(
      `Missing required configuration: ${missing.join(', ')}. ` +
        'Set DRY_RUN=1 to run with mocks.',
    );
  }

  if (env.MIN_USD_CENTS > env.MAX_USD_CENTS) {
    throw new Error('MIN_USD_CENTS must be <= MAX_USD_CENTS');
  }

  if (
    !dryRun &&
    env.NAVIO_NETWORK === 'mainnet' &&
    env.NAVIO_CREATION_HEIGHT <= 0
  ) {
    throw new Error(
      'NAVIO_CREATION_HEIGHT must be the wallet creation height on mainnet ' +
        '(otherwise the audit wallet scans from genesis)',
    );
  }

  if (env.NAVIO_AUDIT_KEY && !/^[0-9a-fA-F]{160}$/.test(env.NAVIO_AUDIT_KEY)) {
    throw new Error(
      'NAVIO_AUDIT_KEY must be 160 hex characters (32-byte view key || 48-byte spend key)',
    );
  }

  const feedbackUrl = env.FEEDBACK_URL.trim();
  if (feedbackUrl) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(feedbackUrl);
    } catch {
      throw new Error('FEEDBACK_URL must be a valid URL');
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error('FEEDBACK_URL must be an http:// or https:// URL');
    }
  }
  const feedbackToken = env.FEEDBACK_TOKEN.trim();
  if (feedbackUrl && !feedbackToken) {
    throw new Error('FEEDBACK_TOKEN is required when FEEDBACK_URL is set');
  }
  if (feedbackToken && !feedbackUrl) {
    throw new Error('FEEDBACK_URL is required when FEEDBACK_TOKEN is set');
  }

  if (!dryRun) {
    if (new URL(env.VENICE_API_BASE).protocol !== 'https:') {
      throw new Error('VENICE_API_BASE must use https:// in live mode');
    }
    if (env.HEALTH_TOKEN && env.HEALTH_TOKEN.trim().length < 32) {
      throw new Error('HEALTH_TOKEN must be at least 32 characters');
    }
    if (feedbackToken && feedbackToken.length < 32) {
      throw new Error('FEEDBACK_TOKEN must be at least 32 characters');
    }
  }

  let masterKey: Buffer;
  if (env.MASTER_KEY) {
    masterKey = parseMasterKey(env.MASTER_KEY);
  } else if (dryRun) {
    masterKey = randomBytes(32);
    console.warn(
      '[config] DRY_RUN without MASTER_KEY: generated an ephemeral key. ' +
        'Unrevealed API keys in the database will be unreadable after restart.',
    );
  } else {
    throw new Error('MASTER_KEY is required');
  }

  const config: Config = {
    nodeEnv: env.NODE_ENV,
    port: env.PORT,
    bind: env.BIND,
    baseUrl: env.BASE_URL.replace(/\/+$/, ''),
    logLevel: env.LOG_LEVEL,
    healthToken:
      env.HEALTH_TOKEN && env.HEALTH_TOKEN.trim() !== ''
        ? env.HEALTH_TOKEN.trim()
        : null,
    dbPath: env.DB_PATH,
    navioWalletDbPath: env.NAVIO_WALLET_DB_PATH,
    masterKey,
    dryRun,
    dryRunNavUsd: env.DRY_RUN_NAV_USD,
    dryRunConfirmations: env.DRY_RUN_CONFIRMATIONS,
    navioAuditKey: env.NAVIO_AUDIT_KEY ?? null,
    navioElectrum: env.NAVIO_ELECTRUM_URL
      ? parseElectrumUrl(env.NAVIO_ELECTRUM_URL)
      : null,
    navioNetwork: env.NAVIO_NETWORK,
    navioCreationHeight: env.NAVIO_CREATION_HEIGHT,
    veniceAdminKey: env.VENICE_ADMIN_KEY ?? null,
    veniceApiBase: env.VENICE_API_BASE.replace(/\/+$/, ''),
    priceBufferBps: env.PRICE_BUFFER_BPS,
    priceTaxBps: env.PRICE_TAX_BPS,
    priceCacheSeconds: env.PRICE_CACHE_SECONDS,
    priceStaleSeconds: env.PRICE_STALE_SECONDS,
    priceFetchTimeoutMs: env.PRICE_FETCH_TIMEOUT_MS,
    minUsdCents: env.MIN_USD_CENTS,
    maxUsdCents: env.MAX_USD_CENTS,
    minConfirmations: env.MIN_CONFIRMATIONS,
    largePaymentUsdCents: env.LARGE_PAYMENT_USD_CENTS,
    largeConfirmations: env.LARGE_CONFIRMATIONS,
    paymentDeadlineMs: Math.round(env.PAYMENT_DEADLINE_HOURS * 3_600_000),
    keyTtlDays: env.KEY_TTL_DAYS,
    secretRetentionDays: env.SECRET_RETENTION_DAYS,
    reissueLimit: env.REISSUE_LIMIT,
    issueMaxAttempts: env.ISSUE_MAX_ATTEMPTS,
    maxOpenInvoices: env.MAX_OPEN_INVOICES,
    maxOutstandingUsdCents: env.MAX_OUTSTANDING_USD_CENTS,
    maxActiveKeys: env.MAX_ACTIVE_KEYS,
    issuerIntervalMs: env.ISSUER_INTERVAL_MS,
    reconcileIntervalMs: env.RECONCILE_INTERVAL_MS,
    contact: env.CONTACT,
    feedbackUrl: feedbackUrl ? feedbackUrl.replace(/\/+$/, '') : null,
    feedbackToken: feedbackToken || null,
    feedbackTimeoutMs: env.FEEDBACK_TIMEOUT_MS,
    publicDir: resolve(process.cwd(), 'public'),
    version: '0.1.6',
  };

  ensureRuntimeDirs(config);
  return config;
}

export function ensureRuntimeDirs(config: Config): void {
  for (const path of [config.dbPath, config.navioWalletDbPath]) {
    if (path !== ':memory:') {
      mkdirSync(dirname(resolve(path)), { recursive: true });
    }
  }
}
