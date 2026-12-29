import type { Config } from '../config.js';
import type { PriceStatus } from '../services/pricing.js';
import { formatBpsPercent, formatDuration, formatUsd } from '../lib/time.js';
import { escapeHtml, layout } from './layout.js';

export interface HomeViewOptions {
  config: Config;
  rate: PriceStatus;
  pausedReason: string | null;
  error: string | null;
}

export function renderHome(options: HomeViewOptions): string {
  const { config, rate, pausedReason, error } = options;
  const min = formatUsd(config.minUsdCents);
  const max = formatUsd(config.maxUsdCents);
  const rateAvailable = rate.navUsd !== null && !rate.stale;
  const disabled = !rateAvailable || pausedReason !== null;
  const amounts = [100, 500, 1000, 2500].filter(
    (cents) => cents >= config.minUsdCents && cents <= config.maxUsdCents,
  );

  const amountForms = amounts
    .map(
      (cents) => `
      <form method="post" action="/invoices" class="amount-form">
        <input type="hidden" name="usd_cents" value="${cents}">
        <button class="btn amount" type="submit" ${disabled ? 'disabled' : ''}>
          ${escapeHtml(formatUsd(cents))}
        </button>
      </form>`,
    )
    .join('');

  return layout({
    title: 'Private inference keys for NAV',
    contact: config.contact,
    body: `
    ${
      config.dryRun
        ? '<div class="banner dry">DRY RUN — payments and keys are simulated. No real NAV is accepted.</div>'
        : ''
    }
    <section class="hero">
      <p class="eyebrow">Tor-only key vending</p>
      <h1>Buy a Venice API key with NAV.</h1>
      <p class="lede">
        Pay NAV from any Navio wallet. Get a capped Venice inference key and call
        Venice directly. This server never proxies or stores your prompts.
      </p>
    </section>

    ${
      error
        ? `<div class="banner error">${escapeHtml(error)}</div>`
        : ''
    }
    ${
      pausedReason
        ? `<div class="banner warn">${escapeHtml(pausedReason)}</div>`
        : ''
    }
    ${
      !rateAvailable
        ? '<div class="banner warn">The NAV price feed is unavailable or stale. New invoices are paused.</div>'
        : ''
    }

    <section class="card">
      <div class="rate-row">
        <div>
          <div class="label">Current rate</div>
          <div class="rate">${
            rate.navUsd === null
              ? 'unavailable'
              : `1 NAV = $${rate.navUsd.toFixed(6)}`
          }</div>
        </div>
        <div class="rate-meta">
          <span>${escapeHtml(formatBpsPercent(config.priceBufferBps))} volatility buffer</span>
          <span>${escapeHtml(formatBpsPercent(config.priceTaxBps))} Venice tax included</span>
          <span>Amount fixed for ${formatDuration(config.paymentDeadlineMs)}</span>
        </div>
      </div>

      <div class="amounts">${amountForms}</div>

      <form method="post" action="/invoices" class="custom-form">
        <label for="usd">Custom amount (${min}–${max})</label>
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
            Create invoice
          </button>
        </div>
      </form>
    </section>

    <section class="grid">
      <div class="panel">
        <h2>How it works</h2>
        <ol>
          <li>Pick an amount. The invoice shows an exact NAV amount and a fresh Navio subaddress.</li>
          <li>Send NAV. The invoice credits after ${config.minConfirmations} confirmations (about ${config.minConfirmations * 2} minutes), or ${config.largeConfirmations} confirmations for invoices of ${formatUsd(config.largePaymentUsdCents)} or more.</li>
          <li>Reveal your key once. Point any OpenAI-compatible client at <code>https://api.venice.ai/api/v1</code>.</li>
        </ol>
      </div>
      <div class="panel">
        <h2>What you get</h2>
        <ul>
          <li>A Venice <strong>Inference</strong> key capped at the amount you paid.</li>
          <li>Top up an active key later from its invoice page: the cap increases, the secret stays the same, and the expiry resets to ${config.keyTtlDays} days from the top-up.</li>
          <li>No account, no email, no chat history on this server.</li>
          <li>The key expires ${config.keyTtlDays} days after purchase; a top-up resets the expiry.</li>
          <li>Usage is billed by Venice against the key's cap.</li>
        </ul>
      </div>
      <div class="panel">
        <h2>Privacy, honestly</h2>
        <p>
          Payments are confidential on Navio, and this server does not log IPs or
          prompts. But when you call Venice directly, Venice sees the IP you call
          from. Tor hides your connection to this storefront, not to Venice.
        </p>
        <p>
          Venice models have different privacy tiers: anonymous, private, TEE,
          and E2EE. This key does not force one. Choose the tier you need in the
          model list.
        </p>
      </div>
      <div class="panel">
        <h2>Before you pay</h2>
        <ul>
          <li>Send the exact NAV amount shown. The network fee is paid by your wallet on top; if your wallet subtracts the fee from the amount, send the shortfall to the same address before the deadline.</li>
          <li>Overpayments are not refunded.</li>
          <li>Keys are shown once. Save your key and invoice link before leaving the page.</li>
          <li>No refunds. The service may pause or stop at any time.</li>
        </ul>
      </div>
    </section>

    <p class="fineprint">
      Already bought a key? <a href="/topup">Top up an existing key</a> using the
      invoice link you saved at purchase. Not affiliated with Venice.ai. Keys
      are subject to Venice's terms and acceptable-use policy. By paying, you
      agree to the <a href="/terms">terms</a>.
    </p>
    `,
  });
}
