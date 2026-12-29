import type { Config } from '../config.js';
import type {
  ApiKeyRow,
  InvoiceRow,
  PublicInvoiceStatus,
} from '../types.js';
import {
  formatBpsPercent,
  formatDuration,
  formatNav,
  formatUsd,
  formatUtc,
} from '../lib/time.js';
import { escapeHtml, layout } from './layout.js';

export interface InvoiceViewOptions {
  config: Config;
  invoice: InvoiceRow;
  status: PublicInvoiceStatus;
  qrSvg: string;
  key?: ApiKeyRow;
  canTopUp?: boolean;
  topUpTargetInvoiceId?: string | null;
  topUpTargetKey?: ApiKeyRow;
  error?: string | null;
}

const STATUS_LABEL: Record<PublicInvoiceStatus['status'], string> = {
  awaiting_payment: 'Awaiting payment',
  partial: 'Partial payment',
  confirming: 'Confirming',
  issuing: 'Issuing key',
  ready: 'Key ready',
  revealed: 'Key revealed',
  unclaimed: 'Key unclaimed',
  expired: 'Expired',
  underpaid: 'Underpaid',
  failed: 'Issuance failed',
  revoked: 'Revoked',
  applied: 'Top-up applied',
};

function statusClass(status: PublicInvoiceStatus['status']): string {
  if (status === 'ready') return 'ok';
  if (status === 'revealed') return 'ok';
  if (status === 'applied') return 'ok';
  if (status === 'unclaimed') return 'pending';
  if (
    status === 'expired' ||
    status === 'underpaid' ||
    status === 'failed' ||
    status === 'revoked'
  ) {
    return 'bad';
  }
  return 'pending';
}

export function renderInvoice(options: InvoiceViewOptions): string {
  const {
    config,
    invoice,
    status,
    qrSvg,
    key,
    canTopUp = false,
    topUpTargetInvoiceId = null,
    topUpTargetKey,
    error,
  } = options;
  const contactHelp = config.contact
    ? escapeHtml(config.contact)
    : config.feedbackUrl && config.feedbackToken
      ? '<a href="/feedback">the feedback form</a>'
      : 'the operator';
  const isTopUp = invoice.kind === 'topup';
  const statusLabel =
    status.status === 'issuing' && isTopUp
      ? 'Confirming top-up'
      : status.status === 'failed' && isTopUp
        ? 'Top-up failed'
        : STATUS_LABEL[status.status];
  const receivedSats = Number(status.receivedSats);
  const shortfall = Math.max(0, invoice.nav_sats - receivedSats);
  const shortfallNav = formatNav(shortfall);
  const topUpPrompt =
    !isTopUp && canTopUp
      ? `
      <p class="muted">
        Need more credit? Top up this key. The USD cap increases by the amount
        you pay; the key secret stays the same and the expiry resets to
        ${config.keyTtlDays} days from the top-up.
      </p>
      <p><a class="btn secondary" href="/i/${escapeHtml(invoice.id)}/topup">Top up this key</a></p>`
      : '';

  let action = '';
  if (status.status === 'ready') {
    action = `
      <div class="banner warn">
        Your key is ready. It is shown <strong>once</strong>. Copy it before you
        leave the page; this server deletes its encrypted copy after the reveal.
      </div>
      <form method="post" action="/i/${escapeHtml(invoice.id)}/reveal">
        <button class="btn" type="submit">Reveal my API key</button>
      </form>
      ${topUpPrompt}`;
  } else if (status.status === 'revealed') {
    const keyInfo = key
      ? `
      <dl class="key-facts">
        <div><dt>Key prefix</dt><dd><code>${escapeHtml(key.key_prefix)}…</code></dd></div>
        <div><dt>Cap</dt><dd>${escapeHtml(formatUsd(key.usd_cap_cents))}</dd></div>
        <div><dt>Usage</dt><dd>${escapeHtml(formatUsd(Math.round(key.usage_usd * 100)))}</dd></div>
        <div><dt>Expires</dt><dd>${escapeHtml(new Date(key.expires_at).toISOString().slice(0, 10))}</dd></div>
      </dl>`
      : '';
    action = `
      <div class="banner ok">
        This key has already been revealed. For your security, the secret is not
        stored in retrievable form.
      </div>
      ${keyInfo}
      <p class="muted">
        Lost the key? Self-service reissue is disabled. Contact ${contactHelp}
        with the invoice ID if you need help.
      </p>
      ${topUpPrompt}`;
  } else if (status.status === 'unclaimed') {
    const keyInfo = key
      ? `
      <dl class="key-facts">
        <div><dt>Key prefix</dt><dd><code>${escapeHtml(key.key_prefix)}…</code></dd></div>
        <div><dt>Cap</dt><dd>${escapeHtml(formatUsd(key.usd_cap_cents))}</dd></div>
        <div><dt>Usage</dt><dd>${escapeHtml(formatUsd(Math.round(key.usage_usd * 100)))}</dd></div>
        <div><dt>Expires</dt><dd>${escapeHtml(new Date(key.expires_at).toISOString().slice(0, 10))}</dd></div>
      </dl>`
      : '';
    action = `
      <div class="banner warn">
        This key was never revealed, so its secret was deleted after
        ${config.secretRetentionDays} days. Contact ${contactHelp} with the
        invoice ID if you need help.
      </div>
      ${keyInfo}`;
  } else if (status.status === 'expired') {
    action = `
      <div class="banner bad">
        No payment was detected before the payment deadline. This invoice is
        closed. Nothing was charged.
      </div>`;
  } else if (status.status === 'underpaid') {
    action = `
      <div class="banner bad">
        The payment deadline passed with a partial payment. Received
        ${escapeHtml(formatNav(receivedSats))} NAV of
        ${escapeHtml(formatNav(invoice.nav_sats))} NAV.
        ${
          config.contact
            ? `Contact ${escapeHtml(config.contact)} with the invoice ID if you need help.`
            : 'Contact the operator with the invoice ID if you need help.'
        }
      </div>`;
  } else if (status.status === 'failed') {
    action = `
      <div class="banner bad">
        Payment was confirmed, but ${
          isTopUp ? 'the top-up could not be applied' : 'Venice key creation failed'
        } after several attempts. ${
          config.contact
            ? `Contact ${escapeHtml(config.contact)}`
            : 'Contact the operator'
        } with ${
          isTopUp ? 'top-up invoice ID' : 'invoice ID'
        } <code>${escapeHtml(invoice.id)}</code>.
      </div>`;
  } else if (status.status === 'applied') {
    const capLine = topUpTargetKey
      ? ` Your key's cap is now ${escapeHtml(formatUsd(topUpTargetKey.usd_cap_cents))}.`
      : '';
    const expiryLine = topUpTargetKey
      ? ` The key expiry is now ${escapeHtml(new Date(topUpTargetKey.expires_at).toISOString().slice(0, 10))}.`
      : '';
    action = `
      <div class="banner ok">
        Top-up applied.${capLine}${expiryLine} The key secret did not change.
      </div>
      ${
        topUpTargetInvoiceId
          ? `<p><a class="btn secondary" href="/i/${escapeHtml(topUpTargetInvoiceId)}">Back to key</a></p>`
          : ''
      }`;
  } else if (status.status === 'revoked') {
    action = `
      <div class="banner bad">
        This invoice was revoked. The key is no longer active.
      </div>`;
  }

  const paying =
    status.status === 'awaiting_payment' || status.status === 'partial';
  const trackingPayment =
    paying || status.status === 'confirming' || status.status === 'issuing';
  const paymentPanel = trackingPayment
    ? `
    <section class="card pay-card">
      <div class="pay-grid${paying ? '' : ' no-qr'}">
        ${paying ? `<div class="qr-wrap">${qrSvg}</div>` : ''}
        <div class="pay-details">
          <div class="status-line">
            ${
              paying
                ? `<span id="countdown" data-deadline="${invoice.payment_deadline}">
              ${escapeHtml(formatDuration(invoice.payment_deadline - Date.now()))} left
            </span>`
                : '<span>Payment received</span>'
            }
          </div>

          ${
            paying
              ? `
          <div class="label">Send exactly</div>
          <div class="pay-amount">${escapeHtml(formatNav(invoice.nav_sats))} NAV</div>
          <div class="muted">${invoice.nav_sats.toLocaleString('en-US')} sats</div>

          <div class="label">To this Navio address</div>
          <code id="address" class="address">${escapeHtml(invoice.address)}</code>
          <button class="btn secondary small" type="button" data-copy="#address">
            Copy address
          </button>

          <p class="muted">
            The network fee is paid by your wallet on top of the amount shown;
            this address must receive the full amount. If your wallet subtracts
            the fee from the amount, send the shortfall to the same address
            before the deadline.
          </p>`
              : ''
          }

          <div class="progress-block">
            <div class="progress-head">
              <span>Received</span>
              <span id="received">${escapeHtml(formatNav(receivedSats))} NAV</span>
            </div>
            <div class="progress">
              <div class="progress-bar" id="progress-bar"></div>
            </div>
            <div class="progress-foot">
              <span id="confirmation-text">${
                status.confirmations > 0
                  ? `${status.confirmations} / ${status.requiredConfirmations} confirmations`
                  : 'Waiting for payment'
              }</span>
              <span>${status.requiredConfirmations} confirmations required</span>
            </div>
          </div>

          ${
            paying && shortfall > 0
              ? `<p class="warn-text">Still due: ${escapeHtml(shortfallNav)} NAV. Send the remainder to the same address before the deadline.</p>`
              : ''
          }
          ${
            status.status === 'confirming'
              ? '<p class="muted">Payment seen. Waiting for block confirmations.</p>'
              : ''
          }
          ${
            status.status === 'issuing'
              ? `<p class="muted">${
                  isTopUp
                    ? 'Payment confirmed. Raising your key’s cap…'
                    : 'Payment confirmed. Creating your Venice key…'
                }</p>`
              : ''
          }
        </div>
      </div>
    </section>`
    : '';

  return layout({
    title: `Invoice ${invoice.id.slice(0, 8)}`,
    contact: config.contact,
    bodyAttributes: {
      'data-invoice-id': invoice.id,
      'data-status': status.status,
      'data-required-sats': status.requiredSats,
      'data-received-sats': status.receivedSats,
    },
    body: `
    <div class="invoice-head">
      <div>
        <p class="eyebrow">${isTopUp ? 'Top-up invoice' : 'Invoice'}</p>
        <h1>${
          isTopUp
            ? `${escapeHtml(formatUsd(invoice.usd_cents))} top-up`
            : `${escapeHtml(formatUsd(invoice.usd_cents))} of Venice credit`
        }</h1>
        <div class="status-line">
          <span class="badge ${statusClass(status.status)}">${escapeHtml(
            statusLabel,
          )}</span>
        </div>
      </div>
      <a class="back" href="/">New invoice</a>
    </div>

    <noscript>
      <div class="banner warn">
        JavaScript is off. Refresh this page to update the payment status.
      </div>
    </noscript>
    ${error ? `<div class="banner error">${escapeHtml(error)}</div>` : ''}
    ${paymentPanel}
    ${action}

    <section class="card details">
      <h2>Details</h2>
      <dl class="key-facts">
        <div><dt>Invoice ID</dt><dd><code>${escapeHtml(invoice.id)}</code></dd></div>
        ${
          isTopUp && topUpTargetInvoiceId
            ? `<div><dt>Key invoice</dt><dd><a href="/i/${escapeHtml(topUpTargetInvoiceId)}"><code>${escapeHtml(topUpTargetInvoiceId)}</code></a></dd></div>`
            : ''
        }
        <div><dt>Locked rate</dt><dd>1 NAV = $${invoice.nav_usd_rate.toFixed(6)}</dd></div>
        <div><dt>Buffer</dt><dd>${escapeHtml(formatBpsPercent(invoice.buffer_bps))}</dd></div>
        <div><dt>Venice tax</dt><dd>${escapeHtml(formatBpsPercent(invoice.tax_bps))}</dd></div>
        <div><dt>Created</dt><dd>${escapeHtml(formatUtc(invoice.created_at))}</dd></div>
        <div><dt>Payment deadline</dt><dd>${escapeHtml(formatUtc(invoice.payment_deadline))}</dd></div>
      </dl>
      <p class="muted">
        The NAV amount was locked when this invoice was created and includes the
        buffer and tax shown above.
        ${
          paying
            ? 'Send from any Navio wallet. Do not send other tokens.'
            : ''
        }
      </p>
      <p class="muted">
        ${
          isTopUp
            ? 'Save this top-up invoice link to check its payment status later:'
            : 'Save this invoice link to come back, reveal your key, and top it up later:'
        }
      </p>
      <code id="invoice-link" class="address">${escapeHtml(`${config.baseUrl}/i/${invoice.id}`)}</code>
      <button class="btn secondary small" type="button" data-copy="#invoice-link">
        Copy invoice link
      </button>
      <p class="muted">
        Anyone with this link can open the invoice, so keep it private.
      </p>
    </section>
    `,
  });
}

export function renderKeyReveal(options: {
  config: Config;
  invoice: InvoiceRow;
  key: ApiKeyRow;
  secret: string;
}): string {
  const { config, invoice, key, secret } = options;
  return layout({
    title: 'Your Venice API key',
    contact: config.contact,
    body: `
    <div class="banner warn">
      <strong>Copy this key now.</strong> It is shown once. This page will not
      show it again, and the server has already deleted its encrypted copy.
    </div>

    <section class="card key-card">
      <p class="eyebrow">Venice Inference key</p>
      <code id="secret" class="secret">${escapeHtml(secret)}</code>
      <button class="btn secondary" type="button" data-copy="#secret">
        Copy key
      </button>

      <dl class="key-facts">
        <div><dt>Cap</dt><dd>${escapeHtml(formatUsd(key.usd_cap_cents))}</dd></div>
        <div><dt>Expires</dt><dd>${escapeHtml(new Date(key.expires_at).toISOString().slice(0, 10))}</dd></div>
        <div><dt>Invoice</dt><dd><code>${escapeHtml(invoice.id)}</code></dd></div>
      </dl>
    </section>

    <section class="card">
      <h2>Save these before you leave</h2>
      <ul>
        <li>Your <strong>Venice API key</strong> above. It is shown once and cannot be recovered.</li>
        <li>Your <strong>invoice link</strong> below. You need it to come back and top up this key later. Anyone with the link can open the invoice and top up the key, so keep it private.</li>
      </ul>
      <div class="label">Invoice link</div>
      <code id="invoice-link" class="address">${escapeHtml(`${config.baseUrl}/i/${invoice.id}`)}</code>
      <button class="btn secondary small" type="button" data-copy="#invoice-link">
        Copy invoice link
      </button>
      <p class="muted">
        Invoice ID: <code>${escapeHtml(invoice.id)}</code>. There are no accounts
        or email recovery; save both items in a password manager or offline note.
      </p>
    </section>

    <section class="card">
      <h2>Use it</h2>
      <p>Any OpenAI-compatible client works:</p>
      <pre><code>base_url = https://api.venice.ai/api/v1
api_key  = ${escapeHtml(secret)}</code></pre>
      <p>Quick check:</p>
      <pre><code>curl https://api.venice.ai/api/v1/models \\
  -H "Authorization: Bearer ${escapeHtml(secret)}"</code></pre>
      <p class="muted">
        The key is created with a ${escapeHtml(formatUsd(key.usd_cap_cents))} cap and
        expires on ${escapeHtml(new Date(key.expires_at).toISOString().slice(0, 10))}.
        Venice applies its credit rules when enforcing the cap. This server never
        sees your prompts or usage.
      </p>
    </section>

    <section class="card">
      <h2>Privacy tiers</h2>
      <p>
        Venice models are marked anonymous, private, TEE, or E2EE. This key does
        not force a tier. Pick models whose privacy matches your threat model.
        Anonymous models may be served by providers that retain prompts; private,
        TEE, and E2EE models have stronger guarantees.
      </p>
      <p class="muted">
        Your calls go directly to Venice, so Venice sees the IP you call from.
        Use a VPN or an E2EE client if that matters to you.
      </p>
    </section>

    <p class="fineprint">
      Lost the key? Return to the <a href="/i/${escapeHtml(invoice.id)}">invoice page</a>
      and contact the operator with the invoice ID; self-service reissue is
      disabled. You can top up the key's cap from the invoice page without
      changing the secret; a top-up resets the expiry to ${config.keyTtlDays}
      days from the top-up.
    </p>
    `,
  });
}

export interface TopUpViewOptions {
  config: Config;
  invoice: InvoiceRow;
  key: ApiKeyRow;
  pausedReason: string | null;
  rateAvailable: boolean;
  error?: string | null;
}

export function renderTopUp(options: TopUpViewOptions): string {
  const { config, invoice, key, pausedReason, rateAvailable, error } = options;
  const min = formatUsd(config.minUsdCents);
  const max = formatUsd(config.maxUsdCents);
  const disabled = !rateAvailable || pausedReason !== null;
  const remainingCents = Math.max(
    0,
    key.usd_cap_cents - Math.round(key.usage_usd * 100),
  );
  const expires = new Date(key.expires_at).toISOString().slice(0, 10);
  const amounts = [1000, 2500, 5000].filter(
    (cents) => cents >= config.minUsdCents && cents <= config.maxUsdCents,
  );
  const amountForms = amounts
    .map(
      (cents) => `
      <form method="post" action="/i/${escapeHtml(invoice.id)}/topup" class="amount-form">
        <input type="hidden" name="usd_cents" value="${cents}">
        <button class="btn amount" type="submit" ${disabled ? 'disabled' : ''}>
          ${escapeHtml(formatUsd(cents))}
        </button>
      </form>`,
    )
    .join('');

  return layout({
    title: `Top up ${invoice.id.slice(0, 8)}`,
    contact: config.contact,
    body: `
    <div class="invoice-head">
      <div>
        <p class="eyebrow">Top up key</p>
        <h1>Add credit to your key</h1>
      </div>
      <a class="back" href="/i/${escapeHtml(invoice.id)}">Back to key</a>
    </div>

    ${error ? `<div class="banner error">${escapeHtml(error)}</div>` : ''}
    ${pausedReason ? `<div class="banner warn">${escapeHtml(pausedReason)}</div>` : ''}
    ${
      !rateAvailable
        ? '<div class="banner warn">The NAV price feed is unavailable or stale. Top-ups are paused.</div>'
        : ''
    }

    <section class="card">
      <h2>Your key</h2>
      <dl class="key-facts">
        <div><dt>Key prefix</dt><dd><code>${escapeHtml(key.key_prefix)}…</code></dd></div>
        <div><dt>Current cap</dt><dd>${escapeHtml(formatUsd(key.usd_cap_cents))}</dd></div>
        <div><dt>Usage</dt><dd>${escapeHtml(formatUsd(Math.round(key.usage_usd * 100)))}</dd></div>
        <div><dt>Remaining</dt><dd>${escapeHtml(formatUsd(remainingCents))}</dd></div>
        <div><dt>Expires</dt><dd>${escapeHtml(expires)}</dd></div>
      </dl>
      <p class="muted">
        A top-up raises this key's USD cap by the amount you buy. The key secret
        stays the same and the expiry resets to ${config.keyTtlDays} days when
        the top-up is applied. The new cap is the current cap plus the top-up
        amount, not the remaining balance plus the top-up.
      </p>
    </section>

    <section class="card">
      <h2>Choose a top-up amount</h2>
      <div class="rate-meta">
        <span>${escapeHtml(formatBpsPercent(config.priceBufferBps))} volatility buffer</span>
        <span>${escapeHtml(formatBpsPercent(config.priceTaxBps))} Venice tax included</span>
        <span>Amount fixed for ${formatDuration(config.paymentDeadlineMs)}</span>
      </div>

      <div class="amounts">${amountForms}</div>

      <form method="post" action="/i/${escapeHtml(invoice.id)}/topup" class="custom-form">
        <label for="usd">Custom top-up (${min}–${max})</label>
        <div class="input-row">
          <span class="prefix">$</span>
          <input
            id="usd"
            name="usd"
            type="number"
            min="${config.minUsdCents / 100}"
            max="${config.maxUsdCents / 100}"
            step="1"
            inputmode="decimal"
            placeholder="25"
            required
            ${disabled ? 'disabled' : ''}
          >
          <button class="btn" type="submit" ${disabled ? 'disabled' : ''}>
            Create top-up invoice
          </button>
        </div>
      </form>
      <p class="muted">
        The top-up invoice shows an exact NAV amount and a fresh Navio subaddress.
        It credits after the same confirmations as a purchase and must be paid
        within ${formatDuration(config.paymentDeadlineMs)}. An applied top-up
        resets the key's expiry to ${config.keyTtlDays} days from the top-up
        (currently ${escapeHtml(expires)}).
      </p>
    </section>
    `,
  });
}
