export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      case "'":
        return '&#39;';
      default:
        return char;
    }
  });
}

export interface LayoutOptions {
  title: string;
  body: string;
  bodyAttributes?: Record<string, string>;
  contact?: string;
}

export function layout(options: LayoutOptions): string {
  const attributes = Object.entries(options.bodyAttributes ?? {})
    .map(
      ([key, value]) =>
        `${escapeHtml(key)}="${escapeHtml(value)}"`,
    )
    .join(' ');
  const contact = options.contact
    ? `<span>Contact: ${escapeHtml(options.contact)}</span>`
    : '';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <meta name="robots" content="noindex, nofollow">
  <title>${escapeHtml(options.title)} — navikeys</title>
  <link rel="stylesheet" href="/style.css">
  <script src="/app.js" defer></script>
</head>
<body ${attributes}>
  <header class="topbar">
    <a class="brand" href="/">navikeys</a>
    <nav>
      <a href="/topup">top up</a>
      <a href="/terms">terms</a>
      <a href="/privacy">privacy</a>
      <a href="/feedback">feedback</a>
    </nav>
  </header>
  <main>
    ${options.body}
  </main>
  <footer>
    <span>Prepaid Venice API keys for NAV. No accounts. No prompts.</span>
    ${contact}
  </footer>
</body>
</html>`;
}
