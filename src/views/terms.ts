import type { Config } from '../config.js';
import { formatBpsPercent } from '../lib/time.js';
import { escapeHtml, layout } from './layout.js';

export function renderTerms(config: Config): string {
  const feedback = Boolean(config.feedbackUrl && config.feedbackToken);
  const contactChannel = config.contact
    ? `at ${escapeHtml(config.contact)}${feedback ? ' or through the <a href="/feedback">feedback form</a>' : ''}`
    : feedback
      ? 'through the <a href="/feedback">feedback form</a>'
      : 'through the channel where you found this service';
  return layout({
    title: 'Terms',
    contact: config.contact,
    body: `
    <section class="card prose">
      <p class="eyebrow">Terms of service</p>
      <h1>Short version</h1>
      <p>
        This is a small, experimental service that sells prepaid Venice AI API
        keys for NAV. It is not affiliated with, endorsed by, or operated by
        Venice.ai.
      </p>
      <ul>
        <li>You must be 18 or older and legally allowed to use the service.</li>
        <li>
          The key is a Venice Inference key subject to Venice's terms and
          acceptable-use policy. You are responsible for how you use it.
        </li>
        <li>
          Keys are created with a USD cap equal to the face amount you selected
          and expire ${config.keyTtlDays} days after purchase. Each applied
          top-up resets the expiry to ${config.keyTtlDays} days from the top-up.
          The NAV price includes the applicable volatility buffer
          (${escapeHtml(formatBpsPercent(config.priceBufferBps))}) and tax
          (${escapeHtml(formatBpsPercent(config.priceTaxBps))}); both are
          included in the NAV charge, not added to the key's USD cap. Venice
          applies its current credit rules when enforcing the cap and expiry.
        </li>
        <li>
          Keys can be topped up while they are active and unexpired. A top-up
          raises the key's USD cap by the face amount purchased and resets its
          expiry to ${config.keyTtlDays} days from when the top-up is applied; it
          does not change the key secret. Top-up payments are final and follow
          the same no-refund rules as key purchases.
        </li>
        <li>
          Payments are final. There are no refunds, including for unused credit,
          expired keys, lost keys, or service shutdown.
        </li>
        <li>
          Overpayments are not refunded. Send the exact NAV amount shown; your
          wallet pays the network fee on top. If a payment arrives short, send
          the remainder to the same address before the payment deadline.
        </li>
        <li>
          The operator may revoke a key or refuse service for abuse, fraud, or
          operational reasons.
        </li>
        <li>
          The service is provided as-is, with no uptime or fitness guarantee. It
          may pause or stop at any time.
        </li>
        <li>
          Do not use the service for illegal content or activity, or in breach of
          Venice's terms.
        </li>
      </ul>
      <p class="muted">
        This page is a plain-language summary, not legal advice. The operator can
        be contacted ${contactChannel}.
      </p>
    </section>
    `,
  });
}

export function renderPrivacy(config: Config): string {
  const feedback = Boolean(config.feedbackUrl && config.feedbackToken);
  return layout({
    title: 'Privacy',
    contact: config.contact,
    body: `
    <section class="card prose">
      <p class="eyebrow">Privacy note</p>
      <h1>What this server knows</h1>
      <p>
        The service is designed to know as little as possible about you. There
        are no accounts, cookies, emails, or chat histories.
      </p>
      <h2>Stored</h2>
      <ul>
        <li>The invoice ID, USD amount, locked NAV rate, and required NAV amount.</li>
        <li>The Navio subaddress and the payment output(s) that paid it.</li>
        <li>The Venice key ID, its cap, expiry, and aggregate usage.</li>
        <li>The encrypted key secret until you reveal it, then only the key prefix and usage.</li>
        <li>
          Top-up invoices and which key they were applied to; this links those
          payments to the original key purchase.
        </li>
        <li>Operational events such as “payment seen” and “key created”.</li>
      </ul>
      <h2>Not stored</h2>
      <ul>
        <li>Your IP address, user agent, or any request log tied to you.</li>
        <li>Your prompts, completions, model choices, or token counts.</li>
        <li>Your name, email, or wallet identity.</li>
        ${feedback ? '<li>Feedback messages sent through this site; they are forwarded to the operator\'s dashboard.</li>' : ''}
      </ul>
      <h2>Leaks to be aware of</h2>
      <ul>
        <li>
          Navio hides amounts, senders, and receivers, but an observer may still
          correlate timing and the fact that a payment happened.
        </li>
        <li>
          Tor hides your connection to this storefront. When you call Venice
          directly, Venice sees the IP you call from.
        </li>
        <li>
          The key's cap, expiry, description, and aggregate usage are visible to
          Venice. The description is a random customer reference, not your
          invoice ID.
        </li>
        <li>
          If you reveal the key on a compromised device, the key is compromised.
        </li>
        ${feedback ? '<li>If you send feedback, the message and any reply contact you include are stored on the operator\'s monitoring machine. Do not include secrets.</li>' : ''}
      </ul>
      <p class="muted">
        Tor is recommended. JavaScript is minimal and local; the page loads no
        third-party assets. Questions: ${config.contact ? escapeHtml(config.contact) : feedback ? '<a href="/feedback">feedback form</a>' : 'contact the operator'}.
      </p>
    </section>
    `,
  });
}
