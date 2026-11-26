import { Response } from 'express';
import { STILL_MIME } from './store-media.util';

/**
 * Sends one stored store-media file. `res.sendFile` answers Range requests
 * (206), which is all a browser <video> needs to play and seek - no stream
 * server. The visibility check ran BEFORE this call, on every request; the
 * cache policy makes every reuse ask again (a hidden / deleted / expired item
 * gets 404 at once, an unchanged visible one costs a body-less 304).
 */
export function sendStoreMedia(
  res: Response,
  file: { path: string; file: string },
  cache: 'public' | 'owner',
): void {
  const ext = file.file.split('.').pop() ?? '';
  res.setHeader('Content-Type', STILL_MIME[ext] ?? 'application/octet-stream');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'");
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader(
    'Cache-Control',
    cache === 'public'
      ? 'private, no-cache, must-revalidate'
      : 'private, no-store',
  );
  res.sendFile(file.path, { dotfiles: 'deny', acceptRanges: true });
}
