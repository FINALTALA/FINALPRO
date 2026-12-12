/** The one layout of every message: a title, short lines, at most one link. */
const SITE = 'ViA';

export type EmailLanguage = 'ar' | 'en';

const escape = (s: string) =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

export function emailPage(
  title: string,
  lines: string[],
  options: {
    language?: EmailLanguage;
    link?: { label: string; url: string } | null;
  } = {},
): { text: string; html: string } {
  const language = options.language ?? 'ar';
  const link = options.link ?? null;
  const signature = language === 'ar' ? `فريق ${SITE}` : `The ${SITE} team`;
  const text = [
    title,
    '',
    ...lines,
    ...(link ? ['', `${link.label}: ${link.url}`] : []),
    '',
    signature,
  ].join('\n');
  const html = `<!doctype html><html lang="${language}" dir="${language === 'ar' ? 'rtl' : 'ltr'}"><body style="font-family:Tahoma,Arial,sans-serif;line-height:1.7;color:#2d2620">
<h1 style="font-size:20px;margin:0 0 16px">${escape(title)}</h1>
${lines.map((l) => `<p style="margin:0 0 10px">${escape(l)}</p>`).join('\n')}
${link ? `<p style="margin:16px 0 0"><a href="${escape(link.url)}" style="color:#6b1f2a">${escape(link.label)}</a></p>\n` : ''}<p style="margin:20px 0 0;color:#6b5f5a">${escape(signature)}</p>
</body></html>`;
  return { text, html };
}

/**
 * A page of the web app, from WEB_PUBLIC_BASE_URL (http/https). Without a
 * usable value there is no link at all - never a guessed or local one.
 */
export function webLink(
  path: string,
  base: string | undefined = process.env.WEB_PUBLIC_BASE_URL,
): string | null {
  if (!base?.trim()) return null;
  try {
    const url = new URL(base.trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}${path}`;
  } catch {
    return null;
  }
}
