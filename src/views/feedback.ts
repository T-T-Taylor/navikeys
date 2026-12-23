import type { Config } from '../config.js';
import { escapeHtml, layout } from './layout.js';

export interface FeedbackViewOptions {
  config: Config;
  enabled: boolean;
  sent: boolean;
  error: string | null;
  message: string;
  contact: string;
}

export function renderFeedback(options: FeedbackViewOptions): string {
  const { config, enabled, sent, error, message, contact } = options;
  const fallback = config.contact
    ? `<p class="muted">You can also reach the operator at ${escapeHtml(config.contact)}.</p>`
    : '';

  if (!enabled) {
    return layout({
      title: 'Feedback',
      contact: config.contact,
      body: `
      <section class="card prose">
        <p class="eyebrow">Feedback</p>
        <h1>Feedback</h1>
        <p>Feedback is not available right now.</p>
        ${fallback}
      </section>
      `,
    });
  }

  return layout({
    title: 'Feedback',
    contact: config.contact,
    body: `
    <section class="card prose">
      <p class="eyebrow">Feedback</p>
      <h1>Send feedback</h1>
      <p class="muted">
        Report a problem, ask a question, or leave a note. Messages are forwarded
        to the operator's dashboard and are not stored on this server. Do not
        include your API key or other secrets.
      </p>
      ${sent ? '<div class="banner ok">Thanks — your feedback was sent.</div>' : ''}
      ${error ? `<div class="banner error">${escapeHtml(error)}</div>` : ''}
      <form method="post" action="/feedback" class="feedback-form">
        <label for="message">Message</label>
        <textarea id="message" name="message" rows="6" maxlength="4000" required>${escapeHtml(message)}</textarea>
        <label for="contact">Reply contact (optional — email, Matrix, etc.)</label>
        <input id="contact" name="contact" type="text" maxlength="200" value="${escapeHtml(contact)}" autocomplete="off">
        <div class="hp" aria-hidden="true">
          <label for="website">Website</label>
          <input id="website" name="website" type="text" tabindex="-1" autocomplete="off">
        </div>
        <button class="btn" type="submit">Send feedback</button>
      </form>
      ${fallback}
    </section>
    `,
  });
}
