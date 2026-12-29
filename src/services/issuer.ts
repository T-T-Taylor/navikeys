import type { Config } from '../config.js';
import type { Logger } from '../logger.js';
import type { ApiKeyRow, InvoiceRow } from '../types.js';
import {
  getApiKeyById,
  getInvoice,
  recordEvent,
  type Db,
} from '../db/index.js';
import { sealSecret } from '../lib/crypto.js';
import { randomId } from '../lib/ids.js';
import { dayMs } from '../lib/time.js';
import { KeyMutationLock } from './keylock.js';
import { VeniceError, type VeniceAdmin } from './venice.js';

export class Issuer {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly locks: KeyMutationLock;

  constructor(
    private readonly db: Db,
    private readonly venice: VeniceAdmin,
    private readonly config: Config,
    private readonly logger: Logger,
  ) {
    this.locks = new KeyMutationLock(db);
  }

  start(): void {
    // A crash between claiming and writing the key leaves ISSUING rows behind.
    this.db
      .prepare(
        "UPDATE invoices SET status = 'PAID', issue_next_at = 0, updated_at = ? WHERE status = 'ISSUING'",
      )
      .run(Date.now());
    this.timer = setInterval(() => {
      void this.tick();
    }, this.config.issuerIntervalMs);
    this.timer.unref();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const invoice = this.db
        .prepare(
          `SELECT * FROM invoices
           WHERE status = 'PAID' AND issue_next_at <= ?
           ORDER BY paid_at ASC LIMIT 1`,
        )
        .get(Date.now()) as InvoiceRow | undefined;
      if (!invoice) return;
      await this.issue(invoice);
    } finally {
      this.running = false;
    }
  }

  /** Try one specific invoice now, used by the CLI. */
  async issueNow(invoiceId: string): Promise<InvoiceRow | undefined> {
    const invoice = getInvoice(this.db, invoiceId);
    if (!invoice) return undefined;
    if (invoice.status !== 'PAID') return invoice;
    await this.issue(invoice);
    return getInvoice(this.db, invoiceId);
  }

  private async issue(invoice: InvoiceRow): Promise<void> {
    const now = Date.now();
    const claim = this.db
      .prepare(
        `UPDATE invoices
         SET status = 'ISSUING', issue_attempts = issue_attempts + 1, updated_at = ?
         WHERE id = ? AND status = 'PAID'`,
      )
      .run(now, invoice.id);
    if (claim.changes === 0) return;

    const attempt = invoice.issue_attempts + 1;
    if (invoice.kind === 'topup') {
      await this.applyTopUp(invoice, attempt);
      return;
    }

    const description = `navikeys:${invoice.customer_ref}`;
    const expiresAt = new Date(now + dayMs(this.config.keyTtlDays));

    try {
      if (attempt > 1) {
        await this.revokeOrphans(description, invoice.id);
      }

      const created = await this.venice.createInferenceKey({
        description,
        usdCents: invoice.usd_cents,
        expiresAt,
      });

      const sealed = sealSecret(created.secret, this.config.masterKey);
      const internalId = randomId(12);

      try {
        const write = this.db.transaction(() => {
          this.db
            .prepare(
              `INSERT INTO api_keys (
                id, invoice_id, venice_key_id, description, usd_cap_cents,
                key_prefix, secret_ciphertext, secret_iv, secret_tag, status,
                usage_usd, last_synced_at, expires_at, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 0, NULL, ?, ?)`,
            )
            .run(
              internalId,
              invoice.id,
              created.id,
              description,
              invoice.usd_cents,
              created.secret.slice(0, 24),
              sealed.ciphertext,
              sealed.iv,
              sealed.tag,
              expiresAt.getTime(),
              now,
            );
          this.db
            .prepare(
              "UPDATE invoices SET status = 'READY', last_error = NULL, updated_at = ? WHERE id = ?",
            )
            .run(Date.now(), invoice.id);
          recordEvent(this.db, invoice.id, 'key.created', {
            veniceKeyId: created.id,
            usdCents: invoice.usd_cents,
          });
        });
        write();
      } catch (writeError) {
        // The key exists at Venice but we could not store its secret.
        // Revoke it rather than leaving an orphan with unknown credentials.
        await this.venice.revokeKey(created.id).catch((revokeError) => {
          this.logger.error(
            {
              invoiceId: invoice.id,
              veniceKeyId: created.id,
              err:
                revokeError instanceof Error
                  ? revokeError.message
                  : String(revokeError),
            },
            'failed to revoke a key after a database write failure',
          );
        });
        throw writeError;
      }

      this.logger.info(
        { invoiceId: invoice.id, veniceKeyId: created.id },
        'issued Venice inference key',
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(
        { invoiceId: invoice.id, attempt, err: message },
        'key issuance failed',
      );

      // If Venice created the key but the response was lost, revoke the orphan.
      try {
        const remote = await this.venice.listKeys();
        const orphan = remote.find((key) => key.description === description);
        if (orphan) {
          await this.venice.revokeKey(orphan.id);
          this.logger.warn(
            { invoiceId: invoice.id, veniceKeyId: orphan.id },
            'revoked orphaned Venice key after failed issuance',
          );
        }
      } catch {
        // Best effort only; the next attempt will try again.
      }

      const status = attempt >= this.config.issueMaxAttempts ? 'FAILED' : 'PAID';
      const nextAt = status === 'PAID' ? Date.now() + this.backoffMs(attempt) : 0;
      this.db
        .prepare(
          `UPDATE invoices
           SET status = ?, last_error = ?, issue_next_at = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(status, message.slice(0, 500), nextAt, Date.now(), invoice.id);
      recordEvent(this.db, invoice.id, 'key.issue_failed', {
        attempt,
        status,
        error: message.slice(0, 300),
      });
    }
  }

  private async applyTopUp(invoice: InvoiceRow, attempt: number): Promise<void> {
    try {
      const initialKey = invoice.target_api_key_id
        ? getApiKeyById(this.db, invoice.target_api_key_id)
        : undefined;
      if (!initialKey) {
        throw new TopUpPermanentError('Top-up target key not found');
      }

      await this.locks.withLock(initialKey.invoice_id, async () => {
        // Re-read inside the lock so a concurrent edit/reissue cannot change
        // the key between the eligibility checks and the Venice PATCH.
        const key = getApiKeyById(this.db, initialKey.id);
        if (!key) {
          throw new TopUpPermanentError('Top-up target key not found');
        }
        if (key.expires_at <= Date.now()) {
          throw new TopUpPermanentError('This key has expired');
        }
        if (key.status === 'REVOKED' || key.status === 'EXPIRED') {
          throw new TopUpPermanentError(`This key is ${key.status.toLowerCase()}`);
        }
        if (key.status === 'UNCLAIMED') {
          throw new TopUpPermanentError('This key is unclaimed');
        }
        if (key.status !== 'ACTIVE' && key.status !== 'EXHAUSTED') {
          throw new TopUpPermanentError('This key is not active');
        }

        let remote;
        try {
          remote = await this.venice.getKey(key.venice_key_id);
        } catch (error) {
          if (error instanceof VeniceError && error.statusCode === 404) {
            throw new TopUpPermanentError('This key no longer exists at Venice');
          }
          throw error;
        }
        if (remote.expiresAt) {
          const remoteExpiry = Date.parse(remote.expiresAt);
          if (Number.isFinite(remoteExpiry) && remoteExpiry <= Date.now()) {
            throw new TopUpPermanentError('This key has expired at Venice');
          }
        }
        if (remote.status && /^(REVOKED|EXPIRED)$/i.test(remote.status)) {
          throw new TopUpPermanentError(
            `This key is ${remote.status.toLowerCase()} at Venice`,
          );
        }

        const previousCapCents = key.usd_cap_cents;
        const newCapCents = previousCapCents + invoice.usd_cents;
        if (
          !Number.isSafeInteger(newCapCents) ||
          newCapCents <= previousCapCents
        ) {
          throw new TopUpPermanentError('Top-up cap is out of range');
        }

        // A top-up resets the key's expiry so the customer always gets a full
        // key lifetime from the latest credit purchase. Send the absolute cap
        // and expiry together: retrying after a database failure re-sends the
        // same cap target instead of adding the top-up twice.
        const now = Date.now();
        const expiresAt = new Date(now + dayMs(this.config.keyTtlDays));
        await this.venice.updateKey(key.venice_key_id, {
          usdCents: newCapCents,
          expiresAt,
        });

        const usageUsd = Math.max(key.usage_usd, remote.usageUsd);
        const status: ApiKeyRow['status'] =
          usageUsd >= (newCapCents / 100) * 0.98 ? 'EXHAUSTED' : 'ACTIVE';
        const write = this.db.transaction(() => {
          this.db
            .prepare(
              `UPDATE api_keys
               SET usd_cap_cents = ?, usage_usd = ?, last_synced_at = ?, status = ?,
                   expires_at = ?
               WHERE id = ?`,
            )
            .run(
              newCapCents,
              usageUsd,
              now,
              status,
              expiresAt.getTime(),
              key.id,
            );
          const updated = this.db
            .prepare(
              `UPDATE invoices
               SET status = 'APPLIED', last_error = NULL, updated_at = ?
               WHERE id = ? AND status = 'ISSUING'`,
            )
            .run(now, invoice.id);
          if (updated.changes !== 1) {
            throw new Error('Top-up invoice is no longer awaiting application');
          }
          recordEvent(this.db, invoice.id, 'topup.applied', {
            targetInvoiceId: key.invoice_id,
            veniceKeyId: key.venice_key_id,
            amountCents: invoice.usd_cents,
            previousCapCents,
            newCapCents,
            previousExpiresAt: key.expires_at,
            newExpiresAt: expiresAt.getTime(),
          });
          recordEvent(this.db, key.invoice_id, 'key.topup_applied', {
            topupInvoiceId: invoice.id,
            amountCents: invoice.usd_cents,
            previousCapCents,
            newCapCents,
            previousExpiresAt: key.expires_at,
            newExpiresAt: expiresAt.getTime(),
          });
        });
        write();

        this.logger.info(
          {
            invoiceId: invoice.id,
            targetInvoiceId: key.invoice_id,
            veniceKeyId: key.venice_key_id,
            previousCapCents,
            newCapCents,
            expiresAt: expiresAt.toISOString(),
          },
          'applied key top-up',
        );
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const permanent = error instanceof TopUpPermanentError;
      const status =
        permanent || attempt >= this.config.issueMaxAttempts ? 'FAILED' : 'PAID';
      const nextAt = status === 'PAID' ? Date.now() + this.backoffMs(attempt) : 0;
      this.logger.error(
        { invoiceId: invoice.id, attempt, permanent, err: message },
        'key top-up failed',
      );
      this.db
        .prepare(
          `UPDATE invoices
           SET status = ?, last_error = ?, issue_next_at = ?, updated_at = ?
           WHERE id = ? AND status = 'ISSUING'`,
        )
        .run(status, message.slice(0, 500), nextAt, Date.now(), invoice.id);
      recordEvent(this.db, invoice.id, 'topup.failed', {
        attempt,
        status,
        error: message.slice(0, 300),
      });
    }
  }

  /** Manual retry for a FAILED invoice, used by the CLI. */
  retry(invoiceId: string): InvoiceRow | undefined {
    this.db
      .prepare(
        // Keep one prior attempt on the clock so the next issue() pass checks for
  // and revokes an orphan left by the failed series before creating a new key.
  "UPDATE invoices SET status = 'PAID', issue_attempts = 1, issue_next_at = 0, last_error = NULL, updated_at = ? WHERE id = ? AND status = 'FAILED'",
      )
      .run(Date.now(), invoiceId);
    return getInvoice(this.db, invoiceId);
  }

  private backoffMs(attempt: number): number {
    return Math.min(5 * 60_000, 2_000 * 2 ** Math.max(0, attempt - 1));
  }

  /**
   * If a previous attempt created a key but the process died before writing it
   * to our database, the description is the only durable link to the orphan.
   */
  private async revokeOrphans(
    description: string,
    invoiceId: string,
  ): Promise<void> {
    // Let failures propagate: creating a replacement while we cannot verify
    // that old keys were revoked could leave two keys with the same credit.
    const remote = await this.venice.listKeys();
    for (const key of remote) {
      if (key.description !== description) continue;
      await this.venice.revokeKey(key.id);
      this.logger.warn(
        { invoiceId, veniceKeyId: key.id },
        'revoked an orphaned Venice key before retry',
      );
    }
  }
}

class TopUpPermanentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TopUpPermanentError';
  }
}
