import { setTimeout as sleep } from 'node:timers/promises';
import type { Db } from '../db/index.js';
import type { PriceQuoteRow } from '../types.js';

export interface PriceQuote {
  navUsd: number;
  fetchedAt: number;
  source: string;
}

export interface PricingOptions {
  bufferBps: number;
  taxBps: number;
  cacheSeconds: number;
  staleSeconds: number;
  dryRun: boolean;
  dryRunRate?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

export interface PriceStatus {
  navUsd: number | null;
  fetchedAt: number | null;
  ageSeconds: number | null;
  stale: boolean;
  source: string | null;
  lastError: string | null;
}

export class PriceUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PriceUnavailableError';
  }
}

const HYPERLIQUID_INFO_URL = 'https://api.hyperliquid.xyz/info';
const HYPERLIQUID_TIMEOUT_MS = 5000;
const MAX_MARK_DEVIATION_BPS = 2_000;
const MAX_STEP_DEVIATION_BPS = 2_000;

interface HyperliquidToken {
  name?: unknown;
  index?: unknown;
  fullName?: unknown;
}

interface HyperliquidSpotPair {
  name?: unknown;
  tokens?: unknown;
}

interface HyperliquidSpotCtx {
  coin?: unknown;
  midPx?: unknown;
  markPx?: unknown;
  dayNtlVlm?: unknown;
}

export class PricingService {
  private cache: PriceQuote | null = null;
  private inflight: Promise<PriceQuote> | null = null;
  private lastError: string | null = null;

  constructor(
    private readonly db: Db,
    private readonly options: PricingOptions,
  ) {
    this.cache = this.loadLatestStored();
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  get bufferBps(): number {
    return this.options.bufferBps;
  }

  get taxBps(): number {
    return this.options.taxBps;
  }

  private cacheMs(): number {
    return this.options.cacheSeconds * 1000;
  }

  private staleMs(): number {
    return this.options.staleSeconds * 1000;
  }

  private loadLatestStored(): PriceQuote | null {
    const row = this.latestStoredRow();
    if (!row) return null;
    return {
      navUsd: row.nav_usd,
      fetchedAt: row.fetched_at,
      source: `${row.source} (stored)`,
    };
  }

  private latestStoredRow(): PriceQuoteRow | undefined {
    return this.db
      .prepare(
        'SELECT * FROM price_quotes ORDER BY id DESC LIMIT 1',
      )
      .get() as PriceQuoteRow | undefined;
  }

  private latestHyperliquidRow(): PriceQuoteRow | undefined {
    return this.db
      .prepare(
        "SELECT * FROM price_quotes WHERE source = 'hyperliquid' ORDER BY id DESC LIMIT 1",
      )
      .get() as PriceQuoteRow | undefined;
  }

  private record(quote: PriceQuote): void {
    this.db
      .prepare(
        'INSERT INTO price_quotes (source, nav_usd, fetched_at) VALUES (?, ?, ?)',
      )
      .run(quote.source, quote.navUsd, quote.fetchedAt);
  }

  async getRate(): Promise<PriceQuote> {
    const now = this.now();
    if (this.cache && now - this.cache.fetchedAt < this.cacheMs()) {
      return this.cache;
    }
    if (!this.inflight) {
      this.inflight = this.resolveRate(now).finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }

  private async resolveRate(now: number): Promise<PriceQuote> {
    if (this.options.dryRun) {
      const quote: PriceQuote = {
        navUsd: this.options.dryRunRate ?? 0.045,
        fetchedAt: now,
        source: 'dry-run',
      };
      this.cache = quote;
      this.record(quote);
      return quote;
    }

    try {
      const quote = await this.fetchFromHyperliquid();
      this.cache = quote;
      this.lastError = null;
      this.record(quote);
      return quote;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.lastError = message;
      const stored = this.loadLatestStored();
      if (stored && now - stored.fetchedAt <= this.staleMs()) {
        this.cache = stored;
        return stored;
      }
      throw new PriceUnavailableError(
        `NAV price is unavailable: ${message}`,
      );
    }
  }

  /** Used before creating a new invoice: stale quotes are refused. */
  async getFreshRate(): Promise<PriceQuote> {
    const quote = await this.getRate();
    if (this.now() - quote.fetchedAt > this.staleMs()) {
      throw new PriceUnavailableError(
        'NAV price is stale; new invoices are paused',
      );
    }
    return quote;
  }

  quote(
    usdCents: number,
    navUsd: number,
  ): {
    requiredSats: number;
    bufferBps: number;
    taxBps: number;
    navUsd: number;
  } {
    const effectiveRate = navUsd * (1 - this.options.bufferBps / 10_000);
    if (
      !Number.isFinite(effectiveRate) ||
      effectiveRate <= 0 ||
      !Number.isFinite(this.options.taxBps) ||
      this.options.taxBps < 0
    ) {
      throw new PriceUnavailableError('Invalid NAV rate');
    }
    // The face USD amount is the key cap. The NAV charge is grossed up for the
    // volatility buffer and then includes the pass-through tax.
    const taxMultiplier = 1 + this.options.taxBps / 10_000;
    const requiredSats = Math.ceil(
      (usdCents * 1_000_000 * taxMultiplier) / effectiveRate,
    );
    if (!Number.isSafeInteger(requiredSats) || requiredSats <= 0) {
      throw new PriceUnavailableError('Calculated NAV amount is out of range');
    }
    return {
      requiredSats,
      bufferBps: this.options.bufferBps,
      taxBps: this.options.taxBps,
      navUsd,
    };
  }

  status(): PriceStatus {
    const now = this.now();
    const quote = this.cache;
    const ageMs = quote ? now - quote.fetchedAt : null;
    return {
      navUsd: quote?.navUsd ?? null,
      fetchedAt: quote?.fetchedAt ?? null,
      ageSeconds: ageMs === null ? null : Math.max(0, Math.floor(ageMs / 1000)),
      stale: ageMs === null || ageMs > this.staleMs(),
      source: quote?.source ?? null,
      lastError: this.lastError,
    };
  }

  private async fetchFromHyperliquid(): Promise<PriceQuote> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const timeoutMs = this.options.timeoutMs ?? HYPERLIQUID_TIMEOUT_MS;
    let lastError: unknown = new Error('price fetch failed');

    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const response = await fetchImpl(HYPERLIQUID_INFO_URL, {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ type: 'spotMetaAndAssetCtxs' }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) {
          throw new Error(`Hyperliquid returned HTTP ${response.status}`);
        }
        const body = (await response.json()) as unknown;
        if (!Array.isArray(body) || body.length < 2) {
          throw new Error('Hyperliquid returned an invalid response');
        }
        const meta = body[0] as {
          tokens?: HyperliquidToken[];
          universe?: HyperliquidSpotPair[];
        };
        const ctxs = body[1] as HyperliquidSpotCtx[];
        if (
          !Array.isArray(meta?.tokens) ||
          !Array.isArray(meta?.universe) ||
          !Array.isArray(ctxs)
        ) {
          throw new Error('Hyperliquid returned invalid spot metadata');
        }

        // Resolve NAV/USDC from token metadata instead of hardcoding the
        // internal pair name (@868 at the time of writing).
        const navTokens = meta.tokens.filter(
          (token) =>
            token.name === 'NAV' &&
            (token.fullName === undefined ||
              token.fullName === null ||
              token.fullName === 'Navio'),
        );
        const usdcToken = meta.tokens.find((token) => token.name === 'USDC');
        const navToken = navTokens.length === 1 ? navTokens[0] : undefined;
        if (
          !navToken ||
          typeof navToken.index !== 'number' ||
          !usdcToken ||
          typeof usdcToken.index !== 'number'
        ) {
          throw new Error('Hyperliquid NAV token is unavailable');
        }
        const navIndex = navToken.index;
        const usdcIndex = usdcToken.index;
        const pair = meta.universe.find(
          (candidate) =>
            Array.isArray(candidate.tokens) &&
            candidate.tokens[0] === navIndex &&
            candidate.tokens[1] === usdcIndex &&
            typeof candidate.name === 'string',
        );
        if (!pair || typeof pair.name !== 'string') {
          throw new Error('Hyperliquid NAV/USDC market is unavailable');
        }
        const ctx = ctxs.find((candidate) => candidate.coin === pair.name);
        const usd =
          typeof ctx?.midPx === 'string' ? Number(ctx.midPx) : Number.NaN;
        if (!Number.isFinite(usd) || usd <= 0) {
          throw new Error('Hyperliquid returned an invalid NAV price');
        }
        const markRaw = ctx?.markPx;
        const markUsd =
          typeof markRaw === 'string'
            ? Number(markRaw)
            : typeof markRaw === 'number'
              ? markRaw
              : Number.NaN;
        if (!Number.isFinite(markUsd) || markUsd <= 0) {
          throw new Error('Hyperliquid returned an invalid NAV mark price');
        }
        const markDeviationBps =
          (Math.abs(usd - markUsd) / markUsd) * 10_000;
        if (markDeviationBps > MAX_MARK_DEVIATION_BPS) {
          throw new Error(
            `Hyperliquid NAV mid/mark deviation is ${(markDeviationBps / 100).toFixed(1)}%`,
          );
        }

        // Refuse sudden jumps relative to the last Hyperliquid quote while
        // that quote is still fresh enough to be actionable. This prevents a
        // thin-book print from pricing invoices far below cost.
        const now = this.now();
        const previous = this.latestHyperliquidRow();
        if (
          previous &&
          now >= previous.fetched_at &&
          now - previous.fetched_at <= this.staleMs() &&
          previous.nav_usd > 0
        ) {
          const stepBps =
            (Math.abs(usd - previous.nav_usd) / previous.nav_usd) * 10_000;
          if (stepBps > MAX_STEP_DEVIATION_BPS) {
            throw new Error(
              `Hyperliquid NAV price moved ${(stepBps / 100).toFixed(1)}% since the last quote`,
            );
          }
        }

        return {
          navUsd: usd,
          fetchedAt: now,
          source: 'hyperliquid',
        };
      } catch (error) {
        lastError = error;
        if (attempt < 2) await sleep(500 * (attempt + 1));
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error('price fetch failed');
  }
}
