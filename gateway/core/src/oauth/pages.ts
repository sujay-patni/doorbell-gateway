/** Minimal server-rendered pages for the authorization flow. No scripts; strict security headers. */

export const PAGE_HEADERS: Record<string, string> = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'content-security-policy':
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

export function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
}

function page(title: string, body: string, refreshSeconds?: number): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${refreshSeconds ? `<meta http-equiv="refresh" content="${refreshSeconds}">` : ''}
<title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:light dark;--fg:#1d1d1f;--muted:#5f6368;--bg:#f6f6f4;--card:#fff;--line:#e3e3e0;--accent:#0b57d0}
@media (prefers-color-scheme:dark){:root{--fg:#ececec;--muted:#a0a0a0;--bg:#151515;--card:#1f1f1f;--line:#333;--accent:#8ab4f8}}
body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;background:var(--bg);color:var(--fg)}
main{max-width:28rem;margin:10vh auto;padding:0 16px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:24px}
h1{font-size:1.25rem;margin:0 0 12px}
p{margin:8px 0;color:var(--muted)}
.code{font:600 2rem/1.2 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.08em;color:var(--fg);margin:16px 0}
.who{color:var(--fg);font-weight:600}
ul{margin:8px 0 0;padding-left:20px;color:var(--fg)}
small{color:var(--muted)}
</style></head><body><main><div class="card">${body}</div>
<p><small>Doorbell gateway · your phone decides who connects</small></p></main></body></html>`;
}

export function waitingPage(input: {
  code: string;
  clientName: string;
  clientHost: string;
  appName: string;
  scopes: { id: string; title: string }[];
}): string {
  return page(
    'Approve on your phone',
    `<h1>Approve on your phone</h1>
<p><span class="who">${escapeHtml(input.clientName)}</span> <small>(${escapeHtml(input.clientHost)})</small>
wants to connect to <span class="who">${escapeHtml(input.appName)}</span>.</p>
<p>Check that your phone shows the same code:</p>
<div class="code">${escapeHtml(input.code)}</div>
<p>It asks for:</p><ul>${input.scopes.map((s) => `<li>${escapeHtml(s.title)}</li>`).join('')}</ul>
<p><small>This page updates by itself. If the code on your phone is different, reject it there.</small></p>`,
    2,
  );
}

export function messagePage(title: string, message: string, status = 200): Response {
  return new Response(page(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`), {
    status,
    headers: PAGE_HEADERS,
  });
}
