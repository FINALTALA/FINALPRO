import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import { PeriodicTask } from '../../common/periodic-task.util';
import { RedisService } from '../../redis/redis.service';
import { loadTryOnMediaConfig, TryOnMediaConfig } from './try-on-media.config';
import { processTryOnImage } from './try-on-media.image';
import {
  PREVIEW_LINK_TTL_SECONDS,
  signPreviewToken,
  verifyPreviewToken,
} from './try-on-media.token';

/** What a stored file is for. Nothing else is accepted. */
export const TRY_ON_MEDIA_KINDS = ['PERSON_INPUT', 'RESULT'] as const;
export type TryOnMediaKind = (typeof TRY_ON_MEDIA_KINDS)[number];

/** Default and longest life of a stored file. */
export const TRY_ON_MEDIA_TTL_MS = 30 * 60_000;
export const TRY_ON_MEDIA_MIN_TTL_MS = 60_000;
/**
 * A file that has not reached its own end but has no Redis record (its
 * write died before the record, or Redis lost the record - a restart
 * without persistence) is an orphan: unreadable at once, removed only
 * once it is at least this old. Far longer than the gap between writing a
 * file and its record.
 */
export const TRY_ON_ORPHAN_GRACE_MS = 2 * 60_000;
/** A created-at stamp more than this ahead of the clock is not ours: left alone. */
const CLOCK_SKEW_MS = 60_000;
const SWEEP_INTERVAL_MS = 5 * 60_000;
const SWEEP_MAX_ENTRIES = 5000;

const RECORD_PREFIX = 'tryon:media:v1:';
/** 256 random bits, lower-case hex: safe on a case-insensitive disk. */
const KEY = /^[0-9a-f]{64}$/;
/**
 * <key>.<created, unix s>.<expires, unix s>.jpg[.part] - the file carries
 * its own two times in its name, set once when it is written and never
 * changed by a read, a copy or the file system. The sweep therefore needs
 * no Redis to tell "ended" (expires has passed) from "lost its record"
 * (not ended yet: kept until it is TRY_ON_ORPHAN_GRACE_MS old). No sidecar
 * file, nothing about the owner or the content.
 */
const FILE = /^([0-9a-f]{64})\.(\d{10})\.(\d{10})\.jpg(\.part)?$/;
const OWNER = /^[0-9a-fA-F-]{36}$/;

interface MediaRecord {
  /** owner (user id) */
  o: string;
  /** kind */
  k: TryOnMediaKind;
  /** expires at, epoch ms (a whole second - the file name's stamp) */
  e: number;
  /** created at, unix seconds (the file name's stamp) */
  c: number;
}

function fileName(key: string, createdSec: number, expiresSec: number) {
  return `${key}.${createdSec}.${expiresSec}.jpg`;
}

export interface StoredTryOnMedia {
  key: string;
  kind: TryOnMediaKind;
  expiresAt: Date;
  width: number;
  height: number;
}

export interface TryOnMediaFile {
  data: Buffer;
  mime: 'image/jpeg';
  kind: TryOnMediaKind;
}

/**
 * «الوسائط الخاصة المؤقتة لتجربة الملابس» V2 - private, short-lived storage
 * for a shopper's own photo and her try-on result. Internal only: no
 * upload route, no public or static URL, no CDN.
 *
 *  - Files: TRY_ON_MEDIA_DIR/<64 hex>.<created>.<expires>.jpg, the
 *    re-encoded copy only (see try-on-media.image.ts). Random keys;
 *    nothing about the owner.
 *  - Who owns a file, what it is and when it ends live in Redis only
 *    (`tryon:media:v1:<key>`, expiring with the file). No database row,
 *    no AuditLog, no Outbox, no notification or email: this service has
 *    no access to any of them, and its logs carry counts only.
 *  - The Redis record is the truth. A file is readable only while its
 *    record exists and names the reader; a file without one is never
 *    served, and the sweep removes it.
 *
 * Races: a read checks the record before and after reading the bytes, so
 * a delete or an expiry that lands meanwhile wins. A delete removes the
 * record first, then the file; if the disk refuses (a reader holding it
 * open on Windows), the next sweep takes it. A write puts the file down
 * first (temp name, then rename) and the record after.
 *
 * Sweep, from the file name alone: past its expiry -> removed at the first
 * pass after it (however young); not yet expired and without a live record
 * -> removed only once older than TRY_ON_ORPHAN_GRACE_MS (so a Redis restart
 * never removes a fresh file at once); with a live record -> kept.
 */
@Injectable()
export class TryOnMediaService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TryOnMediaService.name);
  private config: TryOnMediaConfig | null = null;
  private readonly task = new PeriodicTask(
    SWEEP_INTERVAL_MS,
    async () => {
      await this.sweepOnce();
    },
    (err) => this.logger.error('Try-on media clean-up failed', err as Error),
    'TryOnMediaSweep',
  );

  constructor(private readonly redis: RedisService) {}

  async onModuleInit() {
    const config = loadTryOnMediaConfig();
    if (!config) {
      this.logger.log('Private try-on media is off (not configured)');
      return;
    }
    await this.configure(config);
    this.task.start();
  }

  onModuleDestroy() {
    this.task.stop();
  }

  /** Points the service at its folder (startup, and tests). */
  async configure(config: TryOnMediaConfig): Promise<void> {
    await fs.mkdir(config.dir, { recursive: true, mode: 0o700 });
    this.config = config;
  }

  get enabled(): boolean {
    return this.config !== null;
  }

  private need(): TryOnMediaConfig {
    if (!this.config) {
      throw new ServiceUnavailableException({
        code: 'TRY_ON_MEDIA_UNAVAILABLE',
        message: 'Private try-on media is not configured',
      });
    }
    return this.config;
  }

  private filePath(rec: MediaRecord, key: string, part = false): string {
    if (!KEY.test(key)) throw new Error('Invalid try-on media key');
    const name = fileName(key, rec.c, rec.e / 1000);
    return path.join(this.need().dir, part ? `${name}.part` : name);
  }

  private async record(key: string): Promise<MediaRecord | null> {
    if (!KEY.test(key)) return null;
    const raw = await this.redis.get(RECORD_PREFIX + key);
    if (!raw) return null;
    try {
      const rec = JSON.parse(raw) as MediaRecord;
      if (
        typeof rec.o !== 'string' ||
        !TRY_ON_MEDIA_KINDS.includes(rec.k) ||
        !Number.isSafeInteger(rec.e) ||
        rec.e % 1000 !== 0 ||
        !Number.isSafeInteger(rec.c) ||
        rec.c * 1000 > rec.e
      )
        return null;
      return rec;
    } catch {
      return null;
    }
  }

  /** Removes a file; a refusal other than "already gone" leaves it to the sweep. */
  private async unlinkQuietly(file: string): Promise<boolean> {
    try {
      await fs.unlink(file);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return true;
      this.logger.warn(
        `A try-on media file could not be removed yet (${code})`,
      );
      return false;
    }
  }

  /**
   * Validates, re-encodes and stores one picture for `ownerId`. Throws
   * TryOnImageError for a refused picture (nothing is written then).
   */
  async store(
    ownerId: string,
    kind: TryOnMediaKind,
    input: Buffer,
    opts: { ttlMs?: number; now?: number } = {},
  ): Promise<StoredTryOnMedia> {
    this.need();
    if (!OWNER.test(ownerId)) throw new Error('Invalid try-on media owner');
    if (!TRY_ON_MEDIA_KINDS.includes(kind))
      throw new Error('Invalid try-on media kind');
    const ttlMs = opts.ttlMs ?? TRY_ON_MEDIA_TTL_MS;
    if (
      !Number.isInteger(ttlMs) ||
      ttlMs < TRY_ON_MEDIA_MIN_TTL_MS ||
      ttlMs > TRY_ON_MEDIA_TTL_MS
    )
      throw new Error('Try-on media life must be 1-30 minutes');

    const image = await processTryOnImage(input); // the original stays in memory

    const key = randomBytes(32).toString('hex');
    const now = opts.now ?? Date.now();
    // created rounded up, expires rounded down: the stamps never make a
    // file look older, or live longer, than it really is
    const rec: MediaRecord = {
      o: ownerId,
      k: kind,
      c: Math.ceil(now / 1000),
      e: Math.floor((now + ttlMs) / 1000) * 1000,
    };
    const part = this.filePath(rec, key, true);
    const final = this.filePath(rec, key);
    let recorded = false;
    try {
      await fs.writeFile(part, image.data, { flag: 'wx', mode: 0o600 });
      await fs.rename(part, final);
      const ok = await this.redis.set(
        RECORD_PREFIX + key,
        JSON.stringify(rec),
        'PX',
        rec.e - now,
        'NX',
      );
      if (ok !== 'OK') throw new Error('Try-on media key collision');
      recorded = true;
      return {
        key,
        kind,
        expiresAt: new Date(rec.e),
        width: image.width,
        height: image.height,
      };
    } finally {
      if (!recorded) {
        await this.unlinkQuietly(part);
        await this.unlinkQuietly(final);
      }
    }
  }

  /** The owner's bytes, or null (missing, expired, someone else's, deleted meanwhile). */
  async readOwned(
    ownerId: string,
    key: string,
    now = Date.now(),
  ): Promise<TryOnMediaFile | null> {
    if (!this.config) return null;
    const before = await this.record(key);
    if (!before || before.o !== ownerId || before.e <= now) return null;
    let data: Buffer;
    try {
      data = await fs.readFile(this.filePath(before, key));
    } catch {
      return null;
    }
    const after = await this.record(key);
    if (!after || after.o !== ownerId || after.e <= now) return null;
    return { data, mime: 'image/jpeg', kind: after.k };
  }

  /**
   * A view link for the owner, at most 5 minutes and never past the file's
   * own end. Null when the file is not hers (or gone).
   */
  async issuePreviewLink(
    ownerId: string,
    key: string,
    now = Date.now(),
  ): Promise<{ token: string; expiresAt: Date } | null> {
    if (!this.config) return null;
    const rec = await this.record(key);
    if (!rec || rec.o !== ownerId || rec.e <= now) return null;
    const exp = Math.floor(
      Math.min(now + PREVIEW_LINK_TTL_SECONDS * 1000, rec.e) / 1000,
    );
    if (exp * 1000 <= now) return null;
    return {
      token: signPreviewToken(this.config.previewSecret, key, ownerId, exp),
      expiresAt: new Date(exp * 1000),
    };
  }

  /** Reads through a view link: the link must be valid AND signed for this reader. */
  async readWithLink(
    readerId: string,
    token: unknown,
    now = Date.now(),
  ): Promise<TryOnMediaFile | null> {
    if (!this.config) return null;
    const key = verifyPreviewToken(
      this.config.previewSecret,
      token,
      readerId,
      now,
    );
    if (!key) return null;
    return this.readOwned(readerId, key, now);
  }

  /**
   * Deletes at once. True when it was hers and is now gone; false when
   * there was nothing of hers under that key (the same answer either way).
   */
  async delete(ownerId: string, key: string): Promise<boolean> {
    if (!this.config) return false;
    const rec = await this.record(key);
    if (!rec || rec.o !== ownerId) return false;
    await this.redis.del(RECORD_PREFIX + key); // unreadable from here on
    await this.unlinkQuietly(this.filePath(rec, key));
    return true;
  }

  /**
   * One clean-up pass, decided by each file's own stamps:
   *  - expired (now >= its expiry): removed, with any record left - at the
   *    first pass after its end, however young it is;
   *  - not expired, live record for exactly this file: kept;
   *  - not expired, no record (or a .part): an orphan - removed only once
   *    at least TRY_ON_ORPHAN_GRACE_MS old by its created stamp.
   * Names that are not this service's (or stamps that cannot be its own)
   * are left alone.
   */
  async sweepOnce(
    now = Date.now(),
  ): Promise<{ expired: number; orphans: number }> {
    if (!this.config) return { expired: 0, orphans: 0 };
    const dir = this.config.dir;
    let names: string[];
    try {
      names = (await fs.readdir(dir)).slice(0, SWEEP_MAX_ENTRIES);
    } catch {
      return { expired: 0, orphans: 0 };
    }
    let expired = 0;
    let orphans = 0;
    for (const name of names) {
      const m = FILE.exec(name);
      if (!m) continue;
      const [, key, c, x, part] = m;
      const createdMs = Number(c) * 1000;
      const expiresMs = Number(x) * 1000;
      const lifeMs = expiresMs - createdMs;
      if (
        lifeMs < TRY_ON_MEDIA_MIN_TTL_MS - 1000 ||
        lifeMs > TRY_ON_MEDIA_TTL_MS ||
        createdMs > now + CLOCK_SKEW_MS
      )
        continue; // not a stamp this service writes
      const file = path.join(dir, name);
      const final = name.replace(/\.part$/, '');

      if (now >= expiresMs) {
        const rec = await this.record(key);
        if (rec && fileName(key, rec.c, rec.e / 1000) === final)
          await this.redis.del(RECORD_PREFIX + key);
        if (await this.unlinkQuietly(file)) expired++;
        continue;
      }

      const live = async () => {
        if (part) return false; // a .part never has a record of its own
        const rec = await this.record(key);
        return (
          !!rec && rec.e > now && fileName(key, rec.c, rec.e / 1000) === final
        );
      };
      if (await live()) continue;
      if (now - createdMs < TRY_ON_ORPHAN_GRACE_MS) continue;
      if (await live()) continue; // re-check just before removing
      if (await this.unlinkQuietly(file)) orphans++;
    }
    if (expired || orphans) {
      this.logger.log(
        `Try-on media clean-up: ${expired} expired file(s), ${orphans} orphan file(s)`,
      );
    }
    return { expired, orphans };
  }
}
