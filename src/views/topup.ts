import type { Config } from '../config.js';
import { formatUsd } from '../lib/time.js';
import { escapeHtml, layout } from './layout.js';

export interface TopUpGuideViewOptions {
  config: Config;
  error: string | null;
  invoice: string;
}

export function renderTopUpGuide(options: TopUpGuideViewOptions): string {
  const { config, error, invoice } = options;
  const exampleUrl = `${config.baseUrl}/i/abcdefghijklmnopqrstuvwxyz`;
  return layout({
    title: 'Top up a key',
    contact: config.contact,
    body: `
    <div class="invoice-head">
      <div>
        <p class="eyebrow">Returning customer</p>
        <h1>Top up an existing key</h1>
      </div>
      <a class="back" href="/">New invoice</a>
    </div>

    ${error ? `<div class="banner error">${escapeHtml(error)}</div>` : ''}

    <section class="card">
      <p>
        There are no accounts. To come back and top up a key, use the
        <strong>invoice link</strong> you saved when you bought it (or its
        invoice ID). It looks like <code>${escapeHtml(exampleUrl)}</code>.
      </p>
      <form method="get" action="/topup" class="custom-form">
        <label for="invoice">Invoice link or invoice ID</label>
        <div class="input-row">
          <input
            id="invoice"
            name="invoice"
            type="text"
            value="${escapeHtml(invoice)}"
            placeholder="http://...onion/i/..."
            autocomplete="off"
            required
          >
          <button class="btn" type="submit">Open my invoice</button>
        </div>
      </form>
      <p class="muted">
        The invoice link works like a password: anyone who has it can open the
        invoice and top up the key. Keep it private.
      </p>
    </section>

    <section class="grid">
      <div class="panel">
        <h2>How to top up</h2>
        <ol>
          <li>Open your saved invoice link, or paste the link or invoice ID above.</li>
          <li>On the invoice page, choose <strong>Top up this key</strong>.</li>
          <li>Pick an amount from ${escapeHtml(formatUsd(config.minUsdCents))} to ${escapeHtml(formatUsd(config.maxUsdCents))} and pay the exact NAV amount shown to the fresh address before the deadline.</li>
          <li>After the required confirmations, the key's cap increases by the amount purchased. The key secret stays the same, and the expiry resets to ${config.keyTtlDays} days from the top-up.</li>
        </ol>
      </div>
      <div class="panel">
        <h2>Before you top up</h2>
        <ul>
          <li>Your key must be active or exhausted and not expired, revoked, or unclaimed.</li>
          <li>Only one top-up invoice can be open for a key at a time.</li>
          <li>The network fee is paid by your wallet on top of the NAV amount shown. If your wallet subtracts the fee from the amount, send the shortfall to the same address before the deadline.</li>
          <li>Top-ups are final. There are no refunds.</li>
          <li>Save the top-up invoice link so you can check its payment status.</li>
        </ul>
      </div>
    </section>

    <p class="fineprint">
      Looking for a new key? <a href="/">Buy one here</a>. See the
      <a href="/terms">terms</a>.
    </p>
    `,
  });
}
