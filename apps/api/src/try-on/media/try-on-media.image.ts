import { sniffImage } from '../../uploads/uploads.util';

// sharp's typings resolve to ESM here; require() returns the CJS function
// (same as platform-media/media-validate.ts). Version-pinned in package.json.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const sharp = require('sharp') as typeof import('sharp/dist/index.cjs');

/**
 * «الوسائط الخاصة المؤقتة لتجربة الملابس» V2 - the only way a picture
 * enters the private try-on store. Works on bytes in memory: the original
 * is never written anywhere, only the re-encoded copy is.
 *
 * Decided from the real bytes (magic number + sharp's own decoder),
 * never from a file name, an extension or a declared Content-Type. The
 * output is always a baseline sRGB JPEG with no metadata at all (no EXIF,
 * GPS, XMP, IPTC or ICC - sharp writes none unless asked), upright by the
 * input's EXIF orientation, alpha flattened onto white: what a VTON
 * pipeline (CatVTON class models) takes as input.
 */
export const TRY_ON_IMAGE_LIMITS = {
  /** Bytes in: a phone photo fits comfortably. */
  maxBytes: 10 * 1024 * 1024,
  /** Each side, before any decode (a header can claim anything). */
  minSide: 256,
  maxSide: 6000,
  maxPixels: 24_000_000,
  /** A person photo or a result: nothing thinner than 1:3. */
  maxAspect: 3,
  /** Long edge of the stored copy - more than a VTON model uses. */
  outLongEdge: 1536,
  outQuality: 90,
} as const;

export type TryOnImageRejection =
  | 'EMPTY'
  | 'TOO_LARGE'
  | 'UNSUPPORTED_TYPE'
  | 'FORMAT_MISMATCH'
  | 'ANIMATED'
  | 'UNREADABLE'
  | 'DIMENSIONS';

export class TryOnImageError extends Error {
  constructor(readonly reason: TryOnImageRejection) {
    super(`Try-on image refused: ${reason}`);
  }
}

export interface ProcessedTryOnImage {
  data: Buffer;
  mime: 'image/jpeg';
  width: number;
  height: number;
}

const FORMAT_OF = { jpg: 'jpeg', png: 'png', webp: 'webp' } as const;

export async function processTryOnImage(
  input: Buffer,
): Promise<ProcessedTryOnImage> {
  const L = TRY_ON_IMAGE_LIMITS;
  if (!Buffer.isBuffer(input) || input.length === 0)
    throw new TryOnImageError('EMPTY');
  if (input.length > L.maxBytes) throw new TryOnImageError('TOO_LARGE');

  const sniffed = sniffImage(input.subarray(0, 16));
  if (!sniffed || sniffed.ext === 'gif')
    throw new TryOnImageError('UNSUPPORTED_TYPE');

  // Header only - no pixel is decoded before the dimensions are checked.
  let meta: import('sharp/dist/index.cjs').Metadata;
  try {
    // limitInputPixels off for the header read only: the size rule below
    // answers it, and the decode further down keeps the real limit.
    meta = await sharp(input, {
      failOn: 'error',
      limitInputPixels: false,
    }).metadata();
  } catch {
    throw new TryOnImageError('UNREADABLE');
  }
  if (meta.format !== FORMAT_OF[sniffed.ext])
    throw new TryOnImageError('FORMAT_MISMATCH');
  if ((meta.pages ?? 1) > 1) throw new TryOnImageError('ANIMATED');
  const w = meta.width ?? 0;
  const h = meta.height ?? 0;
  if (
    w < L.minSide ||
    h < L.minSide ||
    w > L.maxSide ||
    h > L.maxSide ||
    w * h > L.maxPixels ||
    Math.max(w, h) / Math.min(w, h) > L.maxAspect
  ) {
    throw new TryOnImageError('DIMENSIONS');
  }

  let data: Buffer;
  let info: { width: number; height: number; format: string };
  try {
    const out = await sharp(input, {
      limitInputPixels: L.maxPixels,
      // a truncated or damaged file is refused, never half-decoded
      failOn: 'truncated',
      pages: 1,
    })
      .rotate()
      .resize({
        width: L.outLongEdge,
        height: L.outLongEdge,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .flatten({ background: '#ffffff' })
      .toColourspace('srgb')
      .jpeg({ quality: L.outQuality, chromaSubsampling: '4:4:4' })
      .toBuffer({ resolveWithObject: true });
    data = out.data;
    info = out.info;
  } catch {
    throw new TryOnImageError('UNREADABLE');
  }
  if (info.format !== 'jpeg' || sniffImage(data)?.ext !== 'jpg')
    throw new TryOnImageError('UNREADABLE');
  return { data, mime: 'image/jpeg', width: info.width, height: info.height };
}
