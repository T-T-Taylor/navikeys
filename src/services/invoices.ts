import type { Config } from '../config.js';
import type { Logger } from '../logger.js';
import type {
  ApiKeyRow,
  InvoiceKind,
  InvoiceRow,
  InvoiceStatus,
  PaymentRow,
  PublicInvoiceStatus,
} from '../types.js';
import { publicInvoiceStatus } from '../types.js';
import { formatNav } from '../lib/time.js';
import { randomId } from '../lib/ids.js';
import {
  getApiKeyByInvoice,
  getInvoice,
  getSetting,
  isUniqueConstraintError,
  recordEvent,
  setSetting,
  type Db,
} from '../db/index.js';
import type {
  NavioOutputRef,
  NavioPayment,
  NavioWallet,
  SubaddressRef,
} from './navio.js';
import type { PricingService } from './pricing.js';
import { KeyMutationLock, LockBusyError } from './keylock.js';

const PAYMENT_STATUSES = ['AWAITING', 'PARTIAL', 'CONFIRMING'] as const;
const CONFIRMATION_STATUSES = [
  'AWAITING',
  'PARTIAL',
  'CONFIRMING',
  'PAID',
] as const;
const RECOMPUTABLE_STATUSES: InvoiceStatus[] = [
  'AWAITING',
  'PARTIAL',
  'CONFIRMING',
  'PAID',
  'EXPIRED',
  'UNDERPAID',
];

function normalizeBlockTime(value: number | null | undefined): number | null {
  if (
    value === null ||
    value === undefined ||
    !Number.isFinite(value) ||
    value <= 0
  ) {
    return null;
  }
  return value < 100_000_000_000
    ? Math.round(value * 1000)
    : Math.round(value);
}

export class InvoiceService {
  private readonly locks: KeyMutationLock;

  constructor(
    private readonly db: Db,
    private readonly pricing: PricingService,
    private readonly navio: NavioWallet,
    private readonly config: Config,
    private readonly logger: Logger,
  ) {
    this.locks = new KeyMutationLock(db);
  }

  async create(usdCents: number): Promise<InvoiceRow> {
    this.validateAmount(usdCents);
    return this.createInvoice(usdCents, 'purchase', null);
  }

  /**
   * A top-up invoice pays for extra cap on an existing key. It follows the
   * same quote, confirmation, and deadline rules as a purchase invoice.
   */
  async createTopUp(
    invoiceId: string,
    usdCents: number,
  ): Promise<InvoiceRow> {
    const target = this.get(invoiceId);
    if (!target) throw new TopUpError(404, 'Invoice not found');
    if (!Number.isInteger(usdCents)) {
      throw new TopUpError(400, 'Enter a valid top-up amount');
    }
    if (
      usdCents < this.config.minUsdCents ||
      usdCents > this.config.maxUsdCents
    ) {
      throw new TopUpError(
        400,
        `Top-up amount must be between $${(this.config.minUsdCents / 100).toFixed(2)} and $${(this.config.maxUsdCents / 100).toFixed(2)}.`,
      );
    }

    try {
      return await this.locks.withLock(target.id, async () => {
        const current = this.get(invoiceId) ?? target;
        const eligibility = this.topUpEligibility(current);
        if (!eligibility.eligible || !eligibility.key) {
          throw new TopUpError(
            409,
            eligibility.reason ?? 'This key is not eligible for a top-up',
          );
        }

        let topUp: InvoiceRow;
        try {
          topUp = await this.createInvoice(
            usdCents,
            'topup',
            eligibility.key.id,
            current,
          );
        } catch (error) {
          if (isUniqueConstraintError(error)) {
            throw new TopUpError(
              409,
              'A top-up invoice is already open for this key.',
            );
          }
          throw error;
        }
        recordEvent(this.db, current.id, 'key.topup_invoice_created', {
          topupInvoiceId: topUp.id,
          usdCents,
        });
        return topUp;
      });
    } catch (error) {
      if (error instanceof LockBusyError) {
        throw new TopUpError(
          409,
          'Another operation is already in progress for this key. Try again shortly.',
        );
      }
      throw error;
    }
  }

  topUpEligibility(invoice: InvoiceRow): {
    eligible: boolean;
    reason: string | null;
    key: ApiKeyRow | null;
  } {
    if (invoice.kind !== 'purchase') {
      return {
        eligible: false,
        reason: 'Top-up invoices cannot be topped up again.',
        key: null,
      };
    }
    if (
      invoice.status === 'AWAITING' ||
      invoice.status === 'PARTIAL' ||
      invoice.status === 'CONFIRMING' ||
      invoice.status === 'PAID' ||
      invoice.status === 'ISSUING'
    ) {
      return {
        eligible: false,
        reason: 'Wait until your key is ready before topping up.',
        key: null,
      };
    }
    if (
      invoice.status !== 'READY' &&
      invoice.status !== 'REVEALED'
    ) {
      return {
        eligible: false,
        reason: 'This invoice does not have an active key to top up.',
        key: null,
      };
    }
    const key = getApiKeyByInvoice(this.db, invoice.id);
    if (!key) {
      return {
        eligible: false,
        reason: 'No key exists for this invoice.',
        key: null,
      };
    }
    if (key.status === 'UNCLAIMED') {
      return {
        eligible: false,
        reason: 'This key is unclaimed; contact the operator before topping up.',
        key,
      };
    }
    if (key.status === 'REVOKED') {
      return {
        eligible: false,
        reason: 'This key was revoked and cannot be topped up.',
        key,
      };
    }
    if (key.status === 'EXPIRED' || key.expires_at <= Date.now()) {
      return {
        eligible: false,
        reason: 'This key has expired and cannot be topped up.',
        key,
      };
    }
    if (key.status !== 'ACTIVE' && key.status !== 'EXHAUSTED') {
      return {
        eligible: false,
        reason: 'This key is not active.',
        key,
      };
    }
    if (this.openTopUpForKey(key.id)) {
      return {
        eligible: false,
        reason: 'A top-up invoice is already open for this key.',
        key,
      };
    }
    return { eligible: true, reason: null, key };
  }

  private openTopUpForKey(apiKeyId: string): InvoiceRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM invoices
         WHERE kind = 'topup' AND target_api_key_id = ?
           AND status IN ('AWAITING','PARTIAL','CONFIRMING','PAID','ISSUING')
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(apiKeyId) as InvoiceRow | undefined;
  }

  private validateAmount(usdCents: number): void {
    if (
      !Number.isInteger(usdCents) ||
      usdCents < this.config.minUsdCents ||
      usdCents > this.config.maxUsdCents
    ) {
      throw new Error(
        `Amount must be between ${this.config.minUsdCents} and ${this.config.maxUsdCents} cents`,
      );
    }
  }

  private async createInvoice(
    usdCents: number,
    kind: InvoiceKind,
    targetApiKeyId: string | null,
    targetInvoice?: InvoiceRow,
  ): Promise<InvoiceRow> {
    const rate = await this.pricing.getFreshRate();
    const quote = this.pricing.quote(usdCents, rate.navUsd);
    const index = this.allocateSubaddressIndex();
    const subaddress = await this.navio.deriveAddress(index);
    const now = Date.now();
    const id = randomId(16);
    const customerRef = randomId(12);

    this.db
      .prepare(
        `INSERT INTO invoices (
          id, customer_ref, usd_cents, nav_sats, nav_usd_rate, buffer_bps, tax_bps,
          kind, target_api_key_id,
          subaddress_account, subaddress_index, address, status,
          received_sats, confirmations, quote_expires_at, payment_deadline,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'AWAITING', 0, 0, ?, ?, ?, ?)`,
      )
      .run(
        id,
        customerRef,
        usdCents,
        quote.requiredSats,
        rate.navUsd,
        quote.bufferBps,
        quote.taxBps,
        kind,
        targetApiKeyId,
        subaddress.account,
        subaddress.index,
        subaddress.address,
        // The NAV amount is fixed for the whole payment window.
        now + this.config.paymentDeadlineMs,
        now + this.config.paymentDeadlineMs,
        now,
        now,
      );

    recordEvent(this.db, id, 'invoice.created', {
      usdCents,
      navSats: quote.requiredSats,
      navUsd: rate.navUsd,
      bufferBps: quote.bufferBps,
      taxBps: quote.taxBps,
      subaddressIndex: subaddress.index,
      kind,
      ...(targetInvoice
        ? {
            targetInvoiceId: targetInvoice.id,
            targetApiKeyId,
          }
        : {}),
    });

    return this.get(id) as InvoiceRow;
  }

  get(id: string): InvoiceRow | undefined {
    return getInvoice(this.db, id);
  }

  /**
   * The SDK's subaddress counter resets on a watch-only restore, so the
   * allocation cursor lives in our database instead.
   */
  private allocateSubaddressIndex(): number {
    const allocate = this.db.transaction(() => {
      const stored = getSetting(this.db, 'next_subaddress_index');
      let next: number;
      if (stored === null) {
        const row = this.db
          .prepare(
            'SELECT COALESCE(MAX(subaddress_index) + 1, 0) AS next FROM invoices WHERE subaddress_account = 0',
          )
          .get() as { next: number };
        next = row.next;
      } else {
        next = Number.parseInt(stored, 10);
      }
      if (!Number.isSafeInteger(next) || next < 0) {
        throw new Error('Subaddress allocation cursor is invalid');
      }
      setSetting(this.db, 'next_subaddress_index', String(next + 1));
      return next;
    });
    return allocate();
  }

  /**
   * Every invoice subaddress, including closed invoices. Re-registering all of
   * them survives the SDK's watch-only restore and lets a late payment to an
   * old invoice still map back to its invoice after a restart.
   */
  allSubaddresses(): SubaddressRef[] {
    return this.db
      .prepare(
        `SELECT subaddress_account AS account, subaddress_index AS "index"
         FROM invoices
         WHERE subaddress_account >= 0
         ORDER BY subaddress_index ASC`,
      )
      .all() as SubaddressRef[];
  }

  getByCustomerRef(customerRef: string): InvoiceRow | undefined {
    return this.db
      .prepare('SELECT * FROM invoices WHERE customer_ref = ?')
      .get(customerRef) as InvoiceRow | undefined;
  }

  requiredConfirmations(invoice: InvoiceRow): number {
    return invoice.usd_cents >= this.config.largePaymentUsdCents
      ? this.config.largeConfirmations
      : this.config.minConfirmations;
  }

  applyPayment(payment: NavioPayment): InvoiceRow | null {
    const invoice = this.db
      .prepare(
        'SELECT * FROM invoices WHERE subaddress_account = ? AND subaddress_index = ?',
      )
      .get(payment.account, payment.index) as InvoiceRow | undefined;
    if (!invoice) return null;

    const now = Date.now();
    const existing = this.db
      .prepare('SELECT * FROM payments WHERE output_hash = ?')
      .get(payment.outputHash) as PaymentRow | undefined;

    if (existing) {
      if (existing.orphaned_at === null) {
        const nextHeight =
          payment.blockHeight && payment.blockHeight > 0
            ? payment.blockHeight
            : existing.block_height;
        const blockTime = normalizeBlockTime(payment.blockTime);
        const nextTime =
          blockTime !== null ? blockTime : existing.block_time;
        if (
          nextHeight !== existing.block_height ||
          nextTime !== existing.block_time
        ) {
          this.db
            .prepare(
              `UPDATE payments
               SET block_height = ?, block_time = ?, confirmations = 0, confirmed_at = NULL
               WHERE output_hash = ?`,
            )
            .run(nextHeight, nextTime, payment.outputHash);
        }
        return this.get(existing.invoice_id) ?? null;
      }
      // The output disappeared in a reorg and is now active again.
      const blockTime = normalizeBlockTime(payment.blockTime);
      this.db
        .prepare(
          `UPDATE payments
           SET orphaned_at = NULL, tx_hash = ?, amount_sats = ?, block_height = ?,
               block_time = ?, confirmations = 0, seen_at = ?, confirmed_at = NULL
           WHERE output_hash = ?`,
        )
        .run(
          payment.txHash,
          payment.amountSats,
          payment.blockHeight,
          blockTime ?? existing.block_time,
          now,
          payment.outputHash,
        );
      recordEvent(this.db, existing.invoice_id, 'payment.reappeared', {
        txHash: payment.txHash.slice(0, 16),
        outputHash: payment.outputHash.slice(0, 16),
        amountSats: payment.amountSats,
        blockHeight: payment.blockHeight,
      });
    } else {
      const blockTime = normalizeBlockTime(payment.blockTime);
      this.db
        .prepare(
          `INSERT INTO payments (
            output_hash, invoice_id, tx_hash, amount_sats, block_height,
            block_time, confirmations, seen_at, confirmed_at
          ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, NULL)`,
        )
        .run(
          payment.outputHash,
          invoice.id,
          payment.txHash,
          payment.amountSats,
          payment.blockHeight,
          blockTime,
          now,
        );
      recordEvent(this.db, invoice.id, 'payment.seen', {
        txHash: payment.txHash.slice(0, 16),
        outputHash: payment.outputHash.slice(0, 16),
        amountSats: payment.amountSats,
        blockHeight: payment.blockHeight,
      });
    }

    const targetId = existing?.invoice_id ?? invoice.id;
    const target = this.get(targetId) ?? invoice;
    const received = this.sumReceived(target.id);
    let status = target.status;
    if (PAYMENT_STATUSES.includes(status as (typeof PAYMENT_STATUSES)[number])) {
      if (received >= target.nav_sats) {
        status = 'CONFIRMING';
      } else if (received > 0) {
        status = 'PARTIAL';
      }
    } else if (status === 'EXPIRED') {
      // A late payment must not leave the page claiming nothing was charged.
      status = 'UNDERPAID';
    }

    this.db
      .prepare(
        'UPDATE invoices SET received_sats = ?, status = ?, updated_at = ? WHERE id = ?',
      )
      .run(received, status, now, target.id);

    return this.get(target.id) ?? null;
  }

  /**
   * Reconcile our payment rows with the outputs currently held by the audit
   * wallet. The SDK removes outputs that were orphaned by a chain reorg; any
   * payment row whose output is no longer present must stop counting toward
   * confirmations. If the output is re-mined later, applyPayment/reactivation
   * restores it with a fresh seen_at.
   */
  reconcileOutputs(outputs: NavioOutputRef[], tipHeight: number): void {
    const active = new Map(
      outputs.map((output) => [
        output.outputHash,
        {
          blockHeight: output.blockHeight,
          blockTime: normalizeBlockTime(output.blockTime),
        },
      ]),
    );
    const rows = this.db
      .prepare('SELECT * FROM payments')
      .all() as PaymentRow[];
    const now = Date.now();
    const orphanedInvoices = new Set<string>();
    const changedInvoices = new Set<string>();

    for (const payment of rows) {
      const info = active.get(payment.output_hash);
      if (!info) {
        if (payment.orphaned_at !== null) continue;
        this.db
          .prepare(
            `UPDATE payments
             SET orphaned_at = ?, confirmations = 0, confirmed_at = NULL
             WHERE output_hash = ? AND orphaned_at IS NULL`,
          )
          .run(now, payment.output_hash);
        recordEvent(this.db, payment.invoice_id, 'payment.orphaned', {
          txHash: payment.tx_hash.slice(0, 16),
          outputHash: payment.output_hash.slice(0, 16),
          amountSats: payment.amount_sats,
          blockHeight: payment.block_height,
        });
        orphanedInvoices.add(payment.invoice_id);
        continue;
      }

      const height = info.blockHeight;
      const blockTime = info.blockTime;
      if (payment.orphaned_at !== null) {
        this.db
          .prepare(
            `UPDATE payments
             SET orphaned_at = NULL, confirmations = 0, confirmed_at = NULL,
                 block_height = ?, block_time = ?, seen_at = ?
             WHERE output_hash = ?`,
          )
          .run(
            height ?? payment.block_height,
            blockTime ?? payment.block_time,
            now,
            payment.output_hash,
          );
        recordEvent(this.db, payment.invoice_id, 'payment.reappeared', {
          txHash: payment.tx_hash.slice(0, 16),
          outputHash: payment.output_hash.slice(0, 16),
          amountSats: payment.amount_sats,
          blockHeight: height,
        });
        changedInvoices.add(payment.invoice_id);
      } else {
        const heightChanged =
          height !== null && height > 0 && height !== payment.block_height;
        const timeChanged =
          blockTime !== null && blockTime !== payment.block_time;
        if (heightChanged) {
          this.db
            .prepare(
              `UPDATE payments
               SET block_height = ?, block_time = ?, confirmations = 0, confirmed_at = NULL
               WHERE output_hash = ?`,
            )
            .run(
              height,
              timeChanged ? blockTime : payment.block_time,
              payment.output_hash,
            );
          changedInvoices.add(payment.invoice_id);
        } else if (timeChanged) {
          this.db
            .prepare('UPDATE payments SET block_time = ? WHERE output_hash = ?')
            .run(blockTime, payment.output_hash);
          changedInvoices.add(payment.invoice_id);
        }
      }
    }

    const touched = new Set([...orphanedInvoices, ...changedInvoices]);
    for (const invoiceId of touched) {
      const invoice = getInvoice(this.db, invoiceId);
      if (!invoice) continue;
      const key = getApiKeyByInvoice(this.db, invoiceId);
      if (key) {
        if (orphanedInvoices.has(invoiceId)) {
          recordEvent(this.db, invoiceId, 'payment.orphaned_after_issuance', {
            veniceKeyId: key.venice_key_id,
          });
          this.logger.warn(
            { invoiceId, veniceKeyId: key.venice_key_id },
            'a payment output disappeared after the key was issued',
          );
        }
        continue;
      }
      if (RECOMPUTABLE_STATUSES.includes(invoice.status)) {
        this.refreshInvoice(invoice, tipHeight);
      }
    }
  }

  refreshOpen(tipHeight: number): void {
    const rows = this.db
      .prepare(
        `SELECT * FROM invoices WHERE status IN (${CONFIRMATION_STATUSES.map(
          () => '?',
        ).join(',')})`,
      )
      .all(...CONFIRMATION_STATUSES) as InvoiceRow[];
    for (const invoice of rows) {
      this.refreshInvoice(invoice, tipHeight);
    }
  }

  expireStale(): void {
    const health = this.navio.health();
    if (!health.ready) {
      // Do not mark invoices expired while we cannot see the chain: a payment
      // may already be on its way and would otherwise be classified as late.
      this.logger.warn(
        { lastError: health.lastError },
        'skipping invoice expiry while the Navio watcher is not ready',
      );
      return;
    }
    this.refreshOpen(health.height);
  }

  refreshInvoice(invoice: InvoiceRow, tipHeight: number): InvoiceRow {
    const payments = this.db
      .prepare(
        'SELECT * FROM payments WHERE invoice_id = ? AND orphaned_at IS NULL',
      )
      .all(invoice.id) as PaymentRow[];
    const requiredConfirmations = this.requiredConfirmations(invoice);
    const now = Date.now();

    let received = 0;
    let receivedBeforeDeadline = 0;
    let confirmed = 0;
    let minConfirmations = payments.length > 0 ? Number.POSITIVE_INFINITY : 0;

    for (const payment of payments) {
      received += payment.amount_sats;
      const paymentTime = payment.block_time ?? payment.seen_at;
      if (paymentTime <= invoice.payment_deadline) {
        receivedBeforeDeadline += payment.amount_sats;
      }
      const confirmations =
        payment.block_height && payment.block_height > 0
          ? Math.max(0, tipHeight - payment.block_height + 1)
          : 0;
      if (confirmations >= requiredConfirmations) {
        confirmed += payment.amount_sats;
      }
      minConfirmations = Math.min(minConfirmations, confirmations);

      this.db
        .prepare(
          'UPDATE payments SET confirmations = ?, confirmed_at = ? WHERE output_hash = ?',
        )
        .run(
          confirmations,
          confirmations >= requiredConfirmations ? now : null,
          payment.output_hash,
        );
    }

    if (!Number.isFinite(minConfirmations)) minConfirmations = 0;

    const hasKey = Boolean(
      this.db
        .prepare('SELECT 1 FROM api_keys WHERE invoice_id = ?')
        .get(invoice.id),
    );
    let status = invoice.status;
    let paidAt = invoice.paid_at;

    if (!hasKey && RECOMPUTABLE_STATUSES.includes(invoice.status)) {
      const enoughBeforeDeadline =
        receivedBeforeDeadline >= invoice.nav_sats;
      const pastDeadline = now > invoice.payment_deadline;

      if (enoughBeforeDeadline) {
        if (confirmed >= invoice.nav_sats) {
          status = 'PAID';
          paidAt = paidAt ?? now;
        } else {
          if (invoice.status === 'PAID') {
            this.logger.warn(
              {
                invoiceId: invoice.id,
                confirmed,
                required: invoice.nav_sats,
              },
              'confirmed payment dropped below threshold before key issuance',
            );
            paidAt = null;
          }
          status = 'CONFIRMING';
        }
      } else if (pastDeadline) {
        status = received > 0 ? 'UNDERPAID' : 'EXPIRED';
        paidAt = null;
      } else if (received >= invoice.nav_sats) {
        status = 'CONFIRMING';
      } else if (received > 0) {
        status = 'PARTIAL';
      } else {
        status = 'AWAITING';
      }
    }

    const statusChanged = status !== invoice.status;
    this.db
      .prepare(
        `UPDATE invoices
         SET received_sats = ?, confirmations = ?, status = ?, paid_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(received, minConfirmations, status, paidAt, now, invoice.id);

    if (statusChanged) {
      recordEvent(this.db, invoice.id, 'invoice.status', {
        from: invoice.status,
        to: status,
      });
    }

    return this.get(invoice.id) ?? invoice;
  }

  publicStatus(invoice: InvoiceRow): PublicInvoiceStatus {
    return {
      id: invoice.id,
      kind: invoice.kind,
      status: publicInvoiceStatus(invoice.status),
      amountUsd: (invoice.usd_cents / 100).toFixed(2),
      amountNav: formatNav(invoice.nav_sats),
      requiredSats: String(invoice.nav_sats),
      receivedSats: String(invoice.received_sats),
      confirmations: invoice.confirmations,
      requiredConfirmations: this.requiredConfirmations(invoice),
      keyReady: invoice.status === 'READY',
      address: invoice.address,
      paymentDeadline: invoice.payment_deadline,
      createdAt: invoice.created_at,
    };
  }

  openCount(): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM invoices
         WHERE status IN ('AWAITING','PARTIAL','CONFIRMING','PAID','ISSUING')`,
      )
      .get() as { count: number };
    return row.count;
  }

  activeKeyCount(): number {
    // Count every key that still exists at Venice. EXHAUSTED and UNCLAIMED
    // keys are not usable by the customer, but they still occupy Venice's
    // active-key quota until revoked.
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS count FROM api_keys WHERE status IN ('ACTIVE','EXHAUSTED','UNCLAIMED')",
      )
      .get() as { count: number };
    return row.count;
  }

  /**
   * Contingent liability, not money received. Caps are limits, not reservations.
   */
  outstandingCents(): number {
    const invoiceRow = this.db
      .prepare(
        `SELECT COALESCE(SUM(usd_cents), 0) AS total FROM invoices
         WHERE status IN ('CONFIRMING','PAID','ISSUING')`,
      )
      .get() as { total: number };
    const keyRows = this.db
      .prepare(
        `SELECT usd_cap_cents, usage_usd FROM api_keys
         WHERE status IN ('ACTIVE','EXHAUSTED','UNCLAIMED')`,
      )
      .all() as Array<{ usd_cap_cents: number; usage_usd: number }>;
    const keyTotal = keyRows.reduce(
      (sum, key) =>
        sum +
        Math.max(0, key.usd_cap_cents - Math.round(key.usage_usd * 100)),
      0,
    );
    return invoiceRow.total + keyTotal;
  }

  salesPausedReason(): string | null {
    return this.pausedReason(true);
  }

  /** Top-ups reuse the payment pipeline but do not create a new key. */
  topUpPausedReason(): string | null {
    return this.pausedReason(false);
  }

  private pausedReason(includeActiveKeys: boolean): string | null {
    if (!this.navio.health().ready) {
      return 'The payment watcher is temporarily unavailable. Try again shortly.';
    }
    if (this.openCount() >= this.config.maxOpenInvoices) {
      return 'Too many open invoices. Try again in a few minutes.';
    }
    if (this.outstandingCents() >= this.config.maxOutstandingUsdCents) {
      return 'The current credit limit is fully allocated. Try again later.';
    }
    if (
      includeActiveKeys &&
      this.activeKeyCount() >= this.config.maxActiveKeys
    ) {
      return 'The active key limit has been reached. Try again later.';
    }
    return null;
  }

  private sumReceived(invoiceId: string): number {
    const row = this.db
      .prepare(
        'SELECT COALESCE(SUM(amount_sats), 0) AS total FROM payments WHERE invoice_id = ? AND orphaned_at IS NULL',
      )
      .get(invoiceId) as { total: number };
    return row.total;
  }
}

export class TopUpError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'TopUpError';
  }
}
