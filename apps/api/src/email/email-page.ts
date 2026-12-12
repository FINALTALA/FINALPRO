/**
 * «تصميم البريد» (2026-12-12): the one VIA layout of every transactional
 * message. Built for email clients, not browsers: tables for the layout,
 * inline CSS only, system fonts only (no web font, no SVG, no image of any
 * kind - so nothing depends on a client loading remote or embedded files,
 * and nothing can track an open). Arabic first (RTL); English mirrors it
 * (LTR). The wordmark "VIA" is plain text in a safe serif.
 *
 * Three kinds of message share it:
 *  - code: an emailed code, large and easy to copy, its lifetime under it;
 *  - order: the order's new state, the store name(s), and a dark «عرض
 *    الطلب» button ONLY when WEB_PUBLIC_BASE_URL is a usable public https
 *    address;
 *  - notice: a short security notice with an accent bar.
 * Never in a message: a password, a phone, an address, a SKU / barcode, a
 * price or payment details, a local link.
 */
export type EmailLanguage = 'ar' | 'en';

export type EmailVariant = 'code' | 'order' | 'notice';

/** Inside a line: where the store name(s) go (bold in the HTML version). */
export const STORES = '\u0000stores\u0000';

export interface EmailContent {
  language?: EmailLanguage;
  variant: EmailVariant;
  /** a short label above the title ("تأكيد البريد", "Order update") */
  eyebrow: string;
  title: string;
  /** paragraphs; a line may hold STORES */
  lines: string[];
  /** order messages: the store name(s), already joined */
  stores?: string;
  code?: { value: string; label: string; caption: string };
  /** smaller, muted paragraphs after the main block */
  notes?: string[];
  button?: { label: string; url: string } | null;
}

/** The palette of the VIA header (via-header.module.css). */
const C = {
  page: '#f7f2ea',
  card: '#fffdf9',
  line: '#eadfce',
  wine: '#4a1626',
  gold: '#cda55e',
  ink: '#241b20',
  muted: '#6b5f5a',
  codeBg: '#f7efe4',
  noticeBg: '#fbf6ee',
} as const;

const FONT = {
  ar: "Tahoma,'Segoe UI',Arial,sans-serif",
  en: "'Segoe UI',Helvetica,Arial,sans-serif",
  mark: "Georgia,'Times New Roman',Times,serif",
  code: "'Courier New',Courier,monospace",
} as const;

const FOOTER = {
  ar: [
    'هذه رسالة معاملات من VIA.',
    'لا تردّي على هذه الرسالة، فهذا البريد لا يستقبل الردود.',
  ],
  en: [
    'This is a transactional message from VIA.',
    'Please do not reply to this message - this address does not receive replies.',
  ],
} as const;

const escape = (s: string) =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

function withStores(line: string, stores: string | undefined, html: boolean) {
  const s = stores ?? '';
  if (!html) return line.split(STORES).join(s);
  return line
    .split(STORES)
    .map(escape)
    .join(`<strong style="color:${C.ink}">${escape(s)}</strong>`);
}

export function emailPage(content: EmailContent): {
  text: string;
  html: string;
} {
  const language = content.language ?? 'ar';
  const rtl = language === 'ar';
  const dir = rtl ? 'rtl' : 'ltr';
  const align = rtl ? 'right' : 'left';
  const font = FONT[language];
  const lines = content.lines.map((l) => withStores(l, content.stores, false));
  const button = content.button ?? null;

  const text = [
    'VIA',
    '',
    content.title,
    '',
    ...lines,
    ...(content.code
      ? [
          '',
          `${content.code.label}: ${content.code.value}`,
          content.code.caption,
        ]
      : []),
    ...(content.notes?.length ? ['', ...content.notes] : []),
    ...(button ? ['', `${button.label}: ${button.url}`] : []),
    '',
    '--',
    ...FOOTER[language],
  ].join('\n');

  const p = (inner: string, style = '') =>
    `<p style="margin:0 0 12px;font-family:${font};font-size:16px;line-height:${rtl ? '1.85' : '1.6'};color:${C.ink};${style}">${inner}</p>`;

  const paragraphs = content.lines
    .map((l) => p(withStores(l, content.stores, true)))
    .join('\n');

  const codeBlock = content.code
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 6px">
<tr><td align="center" style="background:${C.codeBg};border:1px solid ${C.line};border-radius:12px;padding:20px 12px 18px">
<div style="font-family:${font};font-size:13px;line-height:1.4;color:${C.muted};margin:0 0 8px">${escape(content.code.label)}</div>
<div dir="ltr" style="font-family:${FONT.code};font-size:36px;line-height:1.2;font-weight:bold;letter-spacing:8px;padding-left:8px;color:${C.wine};-webkit-user-select:all;user-select:all">${escape(content.code.value)}</div>
<div style="font-family:${font};font-size:14px;line-height:1.5;color:${C.ink};margin:10px 0 0">${escape(content.code.caption)}</div>
</td></tr></table>`
    : '';

  const body =
    content.variant === 'notice'
      ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0">
<tr><td dir="${dir}" align="${align}" style="background:${C.noticeBg};border-${rtl ? 'right' : 'left'}:4px solid ${C.gold};border-radius:8px;padding:16px 18px 6px">
${paragraphs}
</td></tr></table>`
      : paragraphs;

  const notes = content.notes?.length
    ? content.notes
        .map((n) =>
          p(escape(n), `font-size:14px;color:${C.muted};margin:14px 0 0`),
        )
        .join('\n')
    : '';

  const buttonBlock = button
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:22px 0 2px">
<tr><td align="center" style="background:${C.ink};border-radius:10px">
<a href="${escape(button.url)}" target="_blank" style="display:inline-block;padding:13px 30px;font-family:${font};font-size:16px;line-height:1.2;font-weight:bold;color:#ffffff;text-decoration:none;border-radius:10px">${escape(button.label)}</a>
</td></tr></table>`
    : '';

  const footer = FOOTER[language]
    .map(
      (f) =>
        `<p style="margin:0 0 4px;font-family:${font};font-size:12px;line-height:1.6;color:${C.muted}">${escape(f)}</p>`,
    )
    .join('\n');

  const html = `<!doctype html>
<html lang="${language}" dir="${dir}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${escape(content.title)}</title>
</head>
<body dir="${dir}" style="margin:0;padding:0;background:${C.page};-webkit-text-size-adjust:100%">
<div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;font-size:1px;line-height:1px;color:${C.page}">${escape(lines[0] ?? content.title)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.page}">
<tr><td align="center" style="padding:28px 12px 32px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px">
<tr><td align="center" style="padding:0 0 22px">
<div dir="ltr" style="font-family:${FONT.mark};font-size:38px;line-height:1;font-weight:bold;letter-spacing:12px;padding-left:12px;color:${C.wine}">VIA</div>
<div style="width:44px;height:2px;line-height:2px;font-size:2px;background:${C.gold};margin:14px auto 0">&nbsp;</div>
</td></tr>
<tr><td dir="${dir}" align="${align}" style="background:${C.card};border:1px solid ${C.line};border-radius:16px;padding:30px 26px 28px;text-align:${align}">
<div style="font-family:${font};font-size:13px;line-height:1.4;font-weight:bold;letter-spacing:${rtl ? '0' : '0.6px'};color:${C.wine};margin:0 0 8px">${escape(content.eyebrow)}</div>
<h1 style="margin:0 0 16px;font-family:${font};font-size:23px;line-height:1.45;font-weight:bold;color:${C.ink}">${escape(content.title)}</h1>
${body}
${codeBlock}
${notes}
${buttonBlock}
</td></tr>
<tr><td dir="${dir}" align="center" style="padding:20px 16px 0;text-align:center">
${footer}
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
  return { text, html };
}

/** Hosts a message must never link to (a developer's or a private machine). */
function isLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h === '0.0.0.0' ||
    h === '::1' ||
    /^127\./.test(h) ||
    /^10\./.test(h) ||
    /^192\.168\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h)
  );
}

/**
 * A page of the web app, from WEB_PUBLIC_BASE_URL. Only a public https
 * address gives a link; empty, invalid, plain http or a local / private host
 * gives none at all - never a guessed or local one.
 */
export function webLink(
  path: string,
  base: string | undefined = process.env.WEB_PUBLIC_BASE_URL,
): string | null {
  if (!base?.trim()) return null;
  try {
    const url = new URL(base.trim());
    if (url.protocol !== 'https:') return null;
    if (isLocalHost(url.hostname)) return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}${path}`;
  } catch {
    return null;
  }
}
