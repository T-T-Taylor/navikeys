import type { Config } from '../config.js';
import { escapeHtml, layout } from './layout.js';

export function renderError(options: {
  config: Config;
  statusCode: number;
  title: string;
  message: string;
}): string {
  return layout({
    title: options.title,
    contact: options.config.contact,
    body: `
    <section class="card prose">
      <p class="eyebrow">Error ${options.statusCode}</p>
      <h1>${escapeHtml(options.title)}</h1>
      <p>${escapeHtml(options.message)}</p>
      <p><a class="btn secondary" href="/">Back to the storefront</a></p>
    </section>
    `,
  });
}
