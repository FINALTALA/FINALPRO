import { BadRequestException } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { existsSync } from 'fs';
import { mkdir, unlink, writeFile } from 'fs/promises';
import * as path from 'path';
import { sniffImage, uploadsDir } from '../uploads/uploads.util';

// mp4box's package "types" field is not reachable with this project's
// node10 module resolution (its typings sit behind "exports"); require()
// returns the CommonJS build. Typed from its own CommonJS declaration -
// the same approach as sharp in uploads/image-dimensions.util.ts.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const MP4Box = require('mp4box') as typeof import('mp4box/dist/mp4box.all.cjs');

/**
 * «ريلز المتجر» / «قصص المتجر» (2026-11-26): the store's own videos and story
 * images. They live OUTSIDE the publicly served /uploads tree (UPLOADS_DIR is
 * served whole with year-long immutable caching), so a hidden, deleted or
 * expired item can never stay reachable by its URL: they are only streamed
 * by StoreMediaController, which re-checks the item on every request (the
 * PD-3 review-media pattern).
 */
export function storeMediaDir(): string {
  const dir = path.resolve(
    process.env.STORE_MEDIA_DIR ?? path.join(process.cwd(), 'store-media'),
  );
  const rel = path.relative(uploadsDir(), dir);
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
    throw new Error(
      'STORE_MEDIA_DIR must not be inside UPLOADS_DIR (that tree is served publicly)',
    );
  }
  return dir;
}

const FILE_NAME = /^[0-9a-f]{32}\.(?:mp4|jpg|png|webp)$/;

/** The absolute path of one stored file, or null for a malformed name. */
export function storeMediaPath(vendorId: string, file: string): string | null {
  if (!FILE_NAME.test(file) || !/^[0-9a-f-]{36}$/.test(vendorId)) return null;
  return path.join(storeMediaDir(), vendorId, file);
}

export async function writeStoreMedia(
  vendorId: string,
  ext: 'mp4' | 'jpg' | 'png' | 'webp',
  buffer: Buffer,
): Promise<string> {
  const name = `${randomBytes(16).toString('hex')}.${ext}`;
  const dir = path.join(storeMediaDir(), vendorId);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, name), buffer, { flag: 'wx' });
  return name;
}

/** Removes a stored file; a file already gone is not an error. */
export async function removeStoreMedia(
  vendorId: string,
  file: string | null,
): Promise<void> {
  if (!file) return;
  const p = storeMediaPath(vendorId, file);
  if (!p || !existsSync(p)) return;
  try {
    await unlink(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

export const MB = 1024 * 1024;

/** Video limits per use (owner decisions 2026-11-26). */
export const VIDEO_LIMITS = {
  reel: { maxBytes: 25 * MB, maxMs: 30_000 },
  story: { maxBytes: 15 * MB, maxMs: 15_000 },
} as const;

/** A story image / a video's poster. */
export const MAX_STILL_BYTES = 5 * MB;

export interface Mp4Facts {
  widthPx: number;
  heightPx: number;
  durationMs: number;
  videoCodec: string;
  audioCodec: string | null;
}

export type Mp4Problem =
  | 'NOT_MP4'
  | 'VIDEO_UNREADABLE'
  | 'VIDEO_NO_TRACK'
  | 'VIDEO_HEVC_NOT_SUPPORTED'
  | 'VIDEO_CODEC_NOT_SUPPORTED'
  | 'VIDEO_AUDIO_NOT_SUPPORTED';

function isFtyp(buf: Buffer): boolean {
  return buf.length >= 12 && buf.subarray(4, 8).toString('latin1') === 'ftyp';
}

/**
 * Reads an MP4's metadata with mp4box (no decoding, no re-encoding - the
 * stored file is the uploaded bytes). Accepts H.264 video only (`avc1` /
 * `avc3`, played by every browser) with AAC audio or none; HEVC is refused
 * by name so the owner is told to export MP4/H.264. Width / height are as
 * DISPLAYED: a track rotated 90° / 270° by its matrix swaps them.
 */
export function inspectMp4(
  buf: Buffer,
): { ok: true; facts: Mp4Facts } | { ok: false; problem: Mp4Problem } {
  if (!isFtyp(buf)) return { ok: false, problem: 'NOT_MP4' };
  let info: import('mp4box/dist/mp4box.all.cjs').Movie | null = null;
  let failed = false;
  try {
    MP4Box.Log.setLogLevel(MP4Box.Log.error);
    const file = MP4Box.createFile();
    file.onReady = (movie) => {
      info = movie;
    };
    file.onError = () => {
      failed = true;
    };
    const ab = buf.buffer.slice(
      buf.byteOffset,
      buf.byteOffset + buf.byteLength,
    ) as ArrayBuffer;
    file.appendBuffer(MP4Box.MP4BoxBuffer.fromArrayBuffer(ab, 0), true);
    file.flush();
  } catch {
    failed = true;
  }
  const movie = info as import('mp4box/dist/mp4box.all.cjs').Movie | null;
  if (failed || !movie || !movie.hasMoov) {
    return { ok: false, problem: 'VIDEO_UNREADABLE' };
  }
  const video = movie.videoTracks[0];
  if (!video) return { ok: false, problem: 'VIDEO_NO_TRACK' };
  const codec = (video.codec ?? '').toLowerCase();
  if (codec.startsWith('hvc1') || codec.startsWith('hev1')) {
    return { ok: false, problem: 'VIDEO_HEVC_NOT_SUPPORTED' };
  }
  if (!codec.startsWith('avc1') && !codec.startsWith('avc3')) {
    return { ok: false, problem: 'VIDEO_CODEC_NOT_SUPPORTED' };
  }
  const audio = movie.audioTracks[0];
  const audioCodec = audio ? (audio.codec ?? '').toLowerCase() : null;
  if (audioCodec !== null && !audioCodec.startsWith('mp4a')) {
    return { ok: false, problem: 'VIDEO_AUDIO_NOT_SUPPORTED' };
  }

  let width = video.video?.width || Math.round(video.track_width);
  let height = video.video?.height || Math.round(video.track_height);
  // tkhd matrix [a b u; c d v; x y w]: a 90° / 270° turn has a = d = 0.
  const m = video.matrix as ArrayLike<number> | undefined;
  if (m && m.length >= 5 && m[0] === 0 && m[4] === 0) {
    [width, height] = [height, width];
  }
  const seconds =
    movie.timescale > 0 && movie.duration > 0
      ? movie.duration / movie.timescale
      : video.timescale > 0
        ? video.duration / video.timescale
        : 0;
  const durationMs = Math.round(seconds * 1000);
  if (!width || !height || !durationMs) {
    return { ok: false, problem: 'VIDEO_UNREADABLE' };
  }
  return {
    ok: true,
    facts: {
      widthPx: width,
      heightPx: height,
      durationMs,
      videoCodec: codec,
      audioCodec,
    },
  };
}

/**
 * Owner decision 2026-11-26: every refused video - not MP4, unreadable, a
 * codec / sound that is not supported (HEVC included), too long, too large,
 * not vertical - gets ONE answer for the user. Which rule it was stays in
 * `details[0].reason` (support / logs only; the screens never show it).
 */
export const VIDEO_NOT_SUPPORTED = 'VIDEO_NOT_SUPPORTED';
const VIDEO_NOT_SUPPORTED_MESSAGE =
  'This video is not supported - upload a vertical MP4 file in H.264';

function refuse(reason: string, extra: Record<string, unknown> = {}): never {
  throw new BadRequestException({
    code: VIDEO_NOT_SUPPORTED,
    message: VIDEO_NOT_SUPPORTED_MESSAGE,
    details: [{ reason, ...extra }],
  });
}

/**
 * Checks an uploaded video against one use's limits and returns its facts,
 * or refuses it with the one VIDEO_NOT_SUPPORTED answer (the rule in details).
 */
export function checkVideo(
  buf: Buffer,
  use: keyof typeof VIDEO_LIMITS,
): Mp4Facts {
  const limits = VIDEO_LIMITS[use];
  if (buf.length > limits.maxBytes) {
    refuse('VIDEO_TOO_LARGE', { max_bytes: limits.maxBytes });
  }
  const read = inspectMp4(buf);
  // (no strictNullChecks in this project: narrow by the key, not by `ok`)
  if ('problem' in read) refuse(read.problem);
  const f = (read as { facts: Mp4Facts }).facts;
  if (f.durationMs > limits.maxMs) {
    refuse('VIDEO_TOO_LONG', {
      max_ms: limits.maxMs,
      duration_ms: f.durationMs,
    });
  }
  if (f.heightPx <= f.widthPx) {
    refuse('VIDEO_NOT_VERTICAL', { width: f.widthPx, height: f.heightPx });
  }
  return f;
}

/** A still (poster / story image): JPEG, PNG or WebP by its own bytes. */
export function checkStill(buf: Buffer): 'jpg' | 'png' | 'webp' {
  if (buf.length > MAX_STILL_BYTES) {
    throw new BadRequestException({
      code: 'IMAGE_TOO_LARGE',
      message: 'The image must be at most 5 MB',
    });
  }
  const image = sniffImage(buf);
  if (!image || image.ext === 'gif') {
    throw new BadRequestException({
      code: 'UNSUPPORTED_IMAGE_TYPE',
      message: 'Only JPEG, PNG or WebP images can be uploaded',
    });
  }
  return image.ext;
}

export const STILL_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  mp4: 'video/mp4',
};
