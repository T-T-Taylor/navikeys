import type { Config } from '../config.js';
import type { Logger } from '../logger.js';
import type { ApiKeyRow, InvoiceRow } from '../types.js';
import {
  getApiKeyById,
  getApiKeyByInvoice,
  getInvoice,
  recordEvent,
  type Db,
} from '../db/index.js';
import { openSecret, sealSecret } from '../lib/crypto.js';
import { KeyMutationLock, LockBusyError } from './keylock.js';
import type { VeniceAdmin } from './venice.js';

export class KeyService {
  private readonly locks: KeyMutationLock;

  constructor(
    private readonly db: Db,
    private readonly venice: VeniceAdmin,
    private readonly config: Config,
    private readonly logger: Logger,
  ) {
    this.locks = new KeyMutationLock(db);
  }

  getKey(invoiceId: string): ApiKeyRow | undefined {
    return getApiKeyByInvoice(this.db, invoiceId);
  }

  getKeyById(id: string): ApiKeyRow | undefined {
    return getApiKeyById(this.db, id);
  }

  reveal(invoiceId: string): {
    invoice: InvoiceRow;
    key: ApiKeyRow;
    secret: string;
  } {
    const invoice = getInvoice(this.db, invoiceId);
    if (!invoice) throw new KeyError(404, 'Invoice not found');
    if (invoice.status !== 'READY') {
      throw new KeyError(409, 'This key is not ready to reveal');
    }
    const key = getApiKeyByInvoice(this.db, invoiceId);
    if (!key) throw new KeyError(409, 'No key exists for this invoice');
    if (key.status === 'EXPIRED' || key.expires_at <= Date.now()) {
      throw new KeyError(409, 'This key has expired');
    }
    if (key.status === 'REVOKED') {
      throw new KeyError(409, 'This key was revoked');
    }
    if (
      !key.secret_ciphertext ||
      !key.secret_iv ||
      !key.secret_tag
    ) {
      throw new KeyError(410, 'This key has already been revealed');
    }

    const secret = openSecret(
      {
        ciphertext: key.secret_ciphertext,
        iv: key.secret_iv,
        tag: key.secret_tag,
      },
      this.config.masterKey,
    );

    const now = Date.now();
    const write = this.db.transaction(() => {
      this.db
        .prepare(
          `UPDATE api_keys
           SET secret_ciphertext = NULL, secret_iv = NULL, secret_tag = NULL,
               revealed_at = ?
           WHERE invoice_id = ?`,
        )
        .run(now, invoiceId);
      this.db
        .prepare(
          "UPDATE invoices SET status = 'REVEALED', revealed_at = ?, updated_at = ? WHERE id = ?",
        )
        .run(now, now, invoiceId);
      recordEvent(this.db, invoiceId, 'key.revealed');
    });
    write();

    return {
      invoice: getInvoice(this.db, invoiceId) as InvoiceRow,
      key: getApiKeyByInvoice(this.db, invoiceId) as ApiKeyRow,
      secret,
    };
  }

  canReissue(invoice: InvoiceRow): boolean {
    if (invoice.reissue_count >= this.config.reissueLimit) return false;
    if (invoice.kind !== 'purchase') return false;
    const key = getApiKeyByInvoice(this.db, invoice.id);
    if (!key) return false;
    if (key.expires_at <= Date.now()) return false;
    if (key.usage_usd >= key.usd_cap_cents / 100) return false;
    // Do not replace the key while a top-up payment for it is in flight.
    const openTopUp = this.db
      .prepare(
        `SELECT 1 FROM invoices
         WHERE kind = 'topup' AND target_api_key_id = ?
           AND status IN ('AWAITING','PARTIAL','CONFIRMING','PAID','ISSUING')
         LIMIT 1`,
      )
      .get(key.id);
    if (openTopUp) return false;
    return invoice.status === 'REVEALED' || key.status === 'UNCLAIMED';
  }

  async reissue(invoiceId: string): Promise<InvoiceRow> {
    try {
      return await this.locks.withLock(invoiceId, () =>
        this.reissueLocked(invoiceId),
      );
    } catch (error) {
      if (error instanceof LockBusyError) {
        throw new KeyError(
          409,
          'Another key operation is already in progress. Try again shortly.',
        );
      }
      throw error;
    }
  }

  private async reissueLocked(invoiceId: string): Promise<InvoiceRow> {
    const invoice = getInvoice(this.db, invoiceId);
    if (!invoice) throw new KeyError(404, 'Invoice not found');
    if (!this.canReissue(invoice)) {
      throw new KeyError(409, 'This invoice is not eligible for reissue');
    }
    const key = getApiKeyByInvoice(this.db, invoiceId);
    if (!key) throw new KeyError(409, 'No key exists for this invoice');

    // A previous reissue may have created a key and then failed before the
    // database write. Revoke anything with this description except the key we
    // are about to replace. If we cannot list keys, abort rather than risk
    // leaving an orphan with spendable credit at Venice.
    try {
      await this.revokeOrphans(key.description, key.venice_key_id);
    } catch (error) {
      throw new KeyError(
        502,
        `Could not check for existing keys at Venice before reissue: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    let usageUsd = key.usage_usd;
    try {
      const remote = await this.venice.getKey(key.venice_key_id);
      usageUsd = Math.max(usageUsd, remote.usageUsd);
    } catch (error) {
      // Using a stale local usage figure could issue more remaining credit
      // than the key actually has. Abort rather than guess.
      throw new KeyError(
        502,
        `Could not read old key usage before reissue: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    const remainingCents = Math.max(
      0,
      key.usd_cap_cents - Math.round(usageUsd * 100),
    );
    if (remainingCents <= 0) {
      throw new KeyError(409, 'This key has no remaining credit');
    }
    if (key.expires_at <= Date.now()) {
      throw new KeyError(409, 'This key has expired');
    }

    const created = await this.venice.createInferenceKey({
      description: key.description,
      usdCents: remainingCents,
      expiresAt: new Date(key.expires_at),
    });

    try {
      await this.venice.revokeKey(key.venice_key_id);
    } catch (error) {
      await this.venice.revokeKey(created.id).catch(() => undefined);
      throw new KeyError(
        502,
        `Could not revoke the old key: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    const sealed = sealSecret(created.secret, this.config.masterKey);
    const now = Date.now();
    try {
      const write = this.db.transaction(() => {
        this.db
          .prepare(
            `UPDATE api_keys
             SET venice_key_id = ?, usd_cap_cents = ?, key_prefix = ?,
                 secret_ciphertext = ?, secret_iv = ?, secret_tag = ?,
                 status = 'ACTIVE', usage_usd = 0, last_synced_at = ?,
                 created_at = ?, revealed_at = NULL, revoked_at = NULL
             WHERE invoice_id = ?`,
          )
          .run(
            created.id,
            remainingCents,
            created.secret.slice(0, 24),
            sealed.ciphertext,
            sealed.iv,
            sealed.tag,
            now,
            now,
            invoiceId,
          );
        this.db
          .prepare(
            `UPDATE invoices
             SET status = 'READY', revealed_at = NULL,
                 reissue_count = reissue_count + 1, updated_at = ?
             WHERE id = ?`,
          )
          .run(now, invoiceId);
        recordEvent(this.db, invoiceId, 'key.reissued', {
          veniceKeyId: created.id,
          remainingCents,
        });
      });
      write();
    } catch (error) {
      await this.venice.revokeKey(created.id).catch(() => undefined);
      throw error;
    }

    return getInvoice(this.db, invoiceId) as InvoiceRow;
  }

  private async revokeOrphans(
    description: string,
    currentVeniceId: string,
  ): Promise<void> {
    const remote = await this.venice.listKeys();
    for (const key of remote) {
      if (key.description !== description || key.id === currentVeniceId) {
        continue;
      }
      await this.venice.revokeKey(key.id);
      this.logger.warn(
        { veniceKeyId: key.id },
        'revoked an orphaned Venice key before reissue',
      );
    }
  }
}

export class KeyError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = 'KeyError';
  }
}
