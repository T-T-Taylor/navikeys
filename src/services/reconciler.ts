import type { Config } from '../config.js';
import type { Logger } from '../logger.js';
import type { ApiKeyRow } from '../types.js';
import { recordEvent, type Db } from '../db/index.js';
import { dayMs } from '../lib/time.js';
import type { InvoiceService } from './invoices.js';
import { VeniceError, type VeniceAdmin } from './venice.js';

export class Reconciler {
  private timer: NodeJS.Timeout | null = null;
  private initialTimer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly db: Db,
    private readonly venice: VeniceAdmin,
    private readonly invoices: InvoiceService,
    private readonly config: Config,
    private readonly logger: Logger,
  ) {}

  start(): void {
    this.timer = setInterval(() => {
      void this.tick();
    }, this.config.reconcileIntervalMs);
    this.timer.unref();
    this.initialTimer = setTimeout(() => {
      void this.tick();
    }, 10_000);
    this.initialTimer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.initialTimer) clearTimeout(this.initialTimer);
    this.timer = null;
    this.initialTimer = null;
  }

  async tick(options: { expireInvoices?: boolean } = {}): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      if (options.expireInvoices !== false) {
        this.invoices.expireStale();
      }

      const now = Date.now();
      const keys = this.db
        .prepare(
          "SELECT * FROM api_keys WHERE status IN ('ACTIVE','EXHAUSTED','UNCLAIMED')",
        )
        .all() as ApiKeyRow[];

      for (const key of keys) {
        if (key.expires_at <= now) {
          await this.revoke(key, 'EXPIRED');
          continue;
        }
        try {
          const remote = await this.venice.getKey(key.venice_key_id);
          const usageUsd = Math.max(key.usage_usd, remote.usageUsd);
          const capUsd = key.usd_cap_cents / 100;
          // Preserve UNCLAIMED so the customer can still reissue the remaining
          // credit after the secret was deleted.
          const status =
            key.status === 'UNCLAIMED'
              ? 'UNCLAIMED'
              : usageUsd >= capUsd * 0.98
                ? 'EXHAUSTED'
                : 'ACTIVE';
          this.db
            .prepare(
              'UPDATE api_keys SET usage_usd = ?, last_synced_at = ?, status = ? WHERE id = ?',
            )
            .run(usageUsd, now, status, key.id);
        } catch (error) {
          if (error instanceof VeniceError && error.statusCode === 404) {
            if (this.config.dryRun) {
              // Mock Venice state is per-process. A dry-run restart must not
              // rewrite real-looking rows as externally revoked.
              this.logger.debug(
                { invoiceId: key.invoice_id },
                'dry-run mock key is unknown after a restart; leaving it alone',
              );
              continue;
            }
            this.db
              .prepare(
                "UPDATE api_keys SET status = 'REVOKED', revoked_at = ? WHERE id = ?",
              )
              .run(now, key.id);
            this.db
              .prepare(
                "UPDATE invoices SET status = 'REVOKED', updated_at = ? WHERE id = ? AND status IN ('READY','REVEALED','UNCLAIMED')",
              )
              .run(now, key.invoice_id);
            recordEvent(this.db, key.invoice_id, 'key.revoked_externally');
          } else {
            this.logger.warn(
              {
                invoiceId: key.invoice_id,
                err: error instanceof Error ? error.message : String(error),
              },
              'key usage sync failed',
            );
          }
        }
      }

      const cutoff = now - dayMs(this.config.secretRetentionDays);
      const unclaimed = this.db
        .prepare(
          `SELECT * FROM api_keys
           WHERE secret_ciphertext IS NOT NULL AND created_at < ?`,
        )
        .all(cutoff) as ApiKeyRow[];
      for (const key of unclaimed) {
        this.db
          .prepare(
            `UPDATE api_keys
             SET secret_ciphertext = NULL, secret_iv = NULL, secret_tag = NULL,
                 status = 'UNCLAIMED'
             WHERE id = ?`,
          )
          .run(key.id);
        this.db
          .prepare(
            "UPDATE invoices SET status = 'UNCLAIMED', updated_at = ? WHERE id = ? AND status = 'READY'",
          )
          .run(now, key.invoice_id);
        recordEvent(this.db, key.invoice_id, 'key.unclaimed');
        this.logger.warn(
          { invoiceId: key.invoice_id },
          'deleted an unrevealed key secret after retention period',
        );
      }
    } finally {
      this.running = false;
    }
  }

  private async revoke(
    key: ApiKeyRow,
    status: 'EXPIRED' | 'REVOKED',
  ): Promise<void> {
    try {
      await this.venice.revokeKey(key.venice_key_id);
    } catch (error) {
      this.logger.warn(
        {
          invoiceId: key.invoice_id,
          err: error instanceof Error ? error.message : String(error),
        },
        'failed to revoke expired Venice key; will retry',
      );
      // Keep the local status unchanged so the next pass retries the revoke
      // and the key still counts against our Venice quota.
      return;
    }
    const now = Date.now();
    this.db
      .prepare('UPDATE api_keys SET status = ?, revoked_at = ? WHERE id = ?')
      .run(status, now, key.id);
    this.db
      .prepare(
        "UPDATE invoices SET status = 'REVOKED', updated_at = ? WHERE id = ? AND status IN ('READY','REVEALED','UNCLAIMED')",
      )
      .run(now, key.invoice_id);
    recordEvent(this.db, key.invoice_id, 'key.expired', {
      veniceKeyId: key.venice_key_id,
    });
  }
}
