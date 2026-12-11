import { createHmac, timingSafeEqual } from 'crypto';

/**
 * «الوسائط الخاصة المؤقتة لتجربة الملابس» V2 - the short-lived view link.
 *
 *   <key>.<exp>.<sig>
 *   sig = HMAC-SHA256(TRY_ON_MEDIA_PREVIEW_SECRET,
 *                     "try-on-media-preview:v1:<key>:<ownerId>:<exp>")
 *
 * The owner's user id is signed in but never written into the link, so the
 * link proves nothing on its own: it verifies only against the id of the
 * session that presents it - the file's owner. A copied link is useless in
 * any other account, and in no account once `exp` (unix seconds) passes.
 */
export const PREVIEW_LINK_TTL_SECONDS = 5 * 60;

const TOKEN = /^([0-9a-f]{64})\.(\d{10})\.([A-Za-z0-9_-]{43})$/;

function sign(
  secret: string,
  key: string,
  ownerId: string,
  exp: number,
): string {
  return createHmac('sha256', secret)
    .update(`try-on-media-preview:v1:${key}:${ownerId}:${exp}`)
    .digest('base64url');
}

export function signPreviewToken(
  secret: string,
  key: string,
  ownerId: string,
  exp: number,
): string {
  return `${key}.${exp}.${sign(secret, key, ownerId, exp)}`;
}

/** The file key when the link is well-formed, unexpired and signed for this reader; else null. */
export function verifyPreviewToken(
  secret: string,
  token: unknown,
  readerId: string,
  nowMs: number,
): string | null {
  if (typeof token !== 'string') return null;
  const m = TOKEN.exec(token);
  if (!m) return null;
  const [, key, expRaw, sig] = m;
  const exp = Number(expRaw);
  if (!Number.isSafeInteger(exp) || exp * 1000 <= nowMs) return null;
  const want = Buffer.from(sign(secret, key, readerId, exp));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  return key;
}
