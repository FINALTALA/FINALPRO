import * as path from 'path';
import { mediaRoot } from '../../platform-media/media-storage';
import { importStagingRoot } from '../../product-import/import-images';
import { reviewMediaDir } from '../../reviews/review-media.util';
import { storeMediaDir } from '../../store-media/store-media.util';
import { uploadsDir } from '../../uploads/uploads.util';

/**
 * «الوسائط الخاصة المؤقتة لتجربة الملابس» V2 - configuration.
 *
 * Two settings, both required together, no defaults:
 *  - TRY_ON_MEDIA_DIR: an absolute folder of its own. Never under the
 *    merchant uploads tree (served at /uploads), the Platform Media
 *    Library, store media, review media, the import staging area, or any
 *    folder named `public`; and none of those may sit inside it.
 *  - TRY_ON_MEDIA_PREVIEW_SECRET: at least 32 characters, and not the
 *    platform MEDIA_PREVIEW_SECRET (a separate key).
 *
 * Neither set: the private media service is off (nothing in V2 needs it
 * yet). Only one set, or a value that breaks a rule above: the API refuses
 * to start - a misconfigured private store must never run half-open.
 */
export interface TryOnMediaConfig {
  dir: string;
  previewSecret: string;
}

export class TryOnMediaConfigError extends Error {}

function inside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Every folder this API serves or shares with other features. */
function otherMediaRoots(): string[] {
  const roots: string[] = [];
  for (const get of [
    uploadsDir,
    mediaRoot,
    storeMediaDir,
    reviewMediaDir,
    importStagingRoot,
  ]) {
    try {
      roots.push(path.resolve(get()));
    } catch {
      // that feature's own setting is invalid - it reports that itself
    }
  }
  return roots;
}

export function loadTryOnMediaConfig(
  env: NodeJS.ProcessEnv = process.env,
): TryOnMediaConfig | null {
  const rawDir = env.TRY_ON_MEDIA_DIR?.trim() ?? '';
  const secret = env.TRY_ON_MEDIA_PREVIEW_SECRET?.trim() ?? '';
  if (!rawDir && !secret) return null;
  if (!rawDir || !secret) {
    throw new TryOnMediaConfigError(
      'TRY_ON_MEDIA_DIR and TRY_ON_MEDIA_PREVIEW_SECRET must be set together',
    );
  }
  if (!path.isAbsolute(rawDir)) {
    throw new TryOnMediaConfigError(
      'TRY_ON_MEDIA_DIR must be an absolute path',
    );
  }
  const dir = path.resolve(rawDir);
  if (dir.split(/[\\/]+/).some((seg) => seg.toLowerCase() === 'public')) {
    throw new TryOnMediaConfigError(
      'TRY_ON_MEDIA_DIR must not be inside a folder named "public"',
    );
  }
  for (const other of otherMediaRoots()) {
    if (inside(dir, other) || inside(other, dir)) {
      throw new TryOnMediaConfigError(
        'TRY_ON_MEDIA_DIR must be separate from every served or shared media folder',
      );
    }
  }
  if (secret.length < 32) {
    throw new TryOnMediaConfigError(
      'TRY_ON_MEDIA_PREVIEW_SECRET must be at least 32 characters',
    );
  }
  if (env.MEDIA_PREVIEW_SECRET && env.MEDIA_PREVIEW_SECRET.trim() === secret) {
    throw new TryOnMediaConfigError(
      'TRY_ON_MEDIA_PREVIEW_SECRET must differ from MEDIA_PREVIEW_SECRET',
    );
  }
  return { dir, previewSecret: secret };
}
