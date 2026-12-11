import { Logger, NotFoundException } from '@nestjs/common';
import { GUARDS_METADATA, MODULE_METADATA } from '@nestjs/common/constants';
import { promises as fs, readdirSync, readFileSync } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SessionAuthGuard } from '../../auth/session-auth.guard';
import { RedisService } from '../../redis/redis.service';
import { uploadsDir } from '../../uploads/uploads.util';
import { TryOnMediaController } from './try-on-media.controller';
import { loadTryOnMediaConfig } from './try-on-media.config';
import {
  processTryOnImage,
  TryOnImageError,
  TRY_ON_IMAGE_LIMITS,
} from './try-on-media.image';
import { TryOnMediaModule } from './try-on-media.module';
import {
  TRY_ON_MEDIA_TTL_MS,
  TRY_ON_ORPHAN_GRACE_MS,
  TryOnMediaService,
} from './try-on-media.service';
import { signPreviewToken } from './try-on-media.token';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const sharp = require('sharp') as typeof import('sharp/dist/index.cjs');

/**
 * «الوسائط الخاصة المؤقتة لتجربة الملابس» V2. Real sharp, a real temporary
 * folder, and an in-memory Redis that honours PX/NX on the same clock as
 * the service (Date.now is moved by the tests).
 */

const OWNER = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const SECRET = 'try-on-test-secret-0123456789abcdef-0123456789';

class FakeRedis {
  readonly map = new Map<string, { v: string; exp: number }>();
  /** called on every get - lets a test act between two reads */
  onGet: ((key: string, n: number) => void) | null = null;
  failSet = false;
  private gets = 0;

  get(key: string): Promise<string | null> {
    this.gets += 1;
    this.onGet?.(key, this.gets);
    const e = this.map.get(key);
    if (!e) return Promise.resolve(null);
    if (e.exp <= Date.now()) {
      this.map.delete(key);
      return Promise.resolve(null);
    }
    return Promise.resolve(e.v);
  }

  set(
    key: string,
    value: string,
    px: string,
    ms: number,
    nx: string,
  ): Promise<'OK' | null> {
    if (this.failSet) return Promise.reject(new Error('redis down'));
    expect([px, nx]).toEqual(['PX', 'NX']);
    const live = this.map.get(key);
    if (live && live.exp > Date.now()) return Promise.resolve(null);
    this.map.set(key, { v: value, exp: Date.now() + ms });
    return Promise.resolve('OK');
  }

  del(key: string): Promise<number> {
    return Promise.resolve(this.map.delete(key) ? 1 : 0);
  }
}

let root: string;
let dir: string;
let redis: FakeRedis;
let svc: TryOnMediaService;
let clock: number;

const files = () => readdirSync(dir).sort();
const sec = (ms: number) => Math.floor(ms / 1000);
/** The name the service gives a file stored at `at` for `ttlMs`. */
const stamped = (key: string, at: number, ttlMs = TRY_ON_MEDIA_TTL_MS) =>
  `${key}.${sec(at)}.${sec(at + ttlMs)}.jpg`;

async function jpegWithGps(w = 800, h = 1000): Promise<Buffer> {
  return sharp({
    create: { width: w, height: h, channels: 3, background: '#7a4b9c' },
  })
    .jpeg({ quality: 80 })
    .withExif({
      IFD0: {
        Make: 'PrivateCamMaker',
        Model: 'SecretPhone 9',
        Artist: 'Jane Shopper',
      },
      IFD3: {
        GPSLatitudeRef: 'N',
        GPSLatitude: '31/1 54/1 1234/100',
        GPSLongitudeRef: 'E',
        GPSLongitude: '35/1 12/1 5678/100',
      },
    })
    .toBuffer();
}

const pngWithAlpha = () =>
  sharp({
    create: {
      width: 600,
      height: 900,
      channels: 4,
      background: { r: 10, g: 200, b: 30, alpha: 0.4 },
    },
  })
    .png()
    .toBuffer();

const webp = (w = 640, h = 960) =>
  sharp({ create: { width: w, height: h, channels: 3, background: '#123456' } })
    .webp()
    .toBuffer();

/** A PNG whose header claims `w` x `h`, with a correct CRC, and almost no data. */
function pngClaiming(w: number, h: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer) => {
    let c = 0xffffffff;
    for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk(
      'IDAT',
      Buffer.from([0x78, 0x9c, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01]),
    ),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'tryon-media-spec-'));
  dir = path.join(root, 'private');
  redis = new FakeRedis();
  svc = new TryOnMediaService(redis as unknown as RedisService);
  await svc.configure({ dir, previewSecret: SECRET });
  clock = Math.floor(Date.now() / 1000) * 1000; // a whole second: exact stamps
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});

afterEach(async () => {
  jest.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------

describe('image processing - only real JPEG/PNG/WebP, re-encoded, nothing kept on refusal', () => {
  const refused = async (input: Buffer, reason: string) => {
    await expect(svc.store(OWNER, 'PERSON_INPUT', input)).rejects.toEqual(
      expect.objectContaining({ reason }),
    );
    expect(files()).toEqual([]);
    expect(redis.map.size).toBe(0);
  };

  it('refuses a non-image whatever it is called (fake extension / fake MIME)', async () => {
    // the service never sees a name or a Content-Type - only bytes
    await refused(
      Buffer.from('<html><script>alert(1)</script></html>'),
      'UNSUPPORTED_TYPE',
    );
    await refused(
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>'),
      'UNSUPPORTED_TYPE',
    );
    await refused(Buffer.from('%PDF-1.7\n%âãÏÓ\n1 0 obj'), 'UNSUPPORTED_TYPE');
    const gif = await sharp({
      create: { width: 300, height: 300, channels: 3, background: '#000' },
    })
      .gif()
      .toBuffer();
    await refused(gif, 'UNSUPPORTED_TYPE');
  });

  it('refuses a damaged file (truncated, or garbage behind a real magic number)', async () => {
    const good = await jpegWithGps();
    await refused(good.subarray(0, Math.floor(good.length / 2)), 'UNREADABLE');
    await refused(
      Buffer.concat([
        Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
        Buffer.alloc(5000, 7),
      ]),
      'UNREADABLE',
    );
    const png = await pngWithAlpha();
    await refused(png.subarray(0, 60), 'UNREADABLE');
  });

  it('refuses an empty or too large file before decoding it', async () => {
    await refused(Buffer.alloc(0), 'EMPTY');
    const big = Buffer.concat([
      await jpegWithGps(),
      Buffer.alloc(TRY_ON_IMAGE_LIMITS.maxBytes, 1),
    ]);
    await refused(big, 'TOO_LARGE');
  });

  it('refuses dangerous dimensions from the header alone (pixel bomb, too small, too thin)', async () => {
    await refused(pngClaiming(30_000, 30_000), 'DIMENSIONS');
    await refused(pngClaiming(6001, 3000), 'DIMENSIONS');
    await refused(await webp(200, 300), 'DIMENSIONS');
    await refused(await webp(3000, 900), 'DIMENSIONS');
  });

  it('refuses an animated image', async () => {
    // a real two-frame animated WebP container (VP8X + ANIM + 2 x ANMF)
    const w = 400;
    const h = 500;
    const u24 = (n: number) =>
      Buffer.from([n & 255, (n >> 8) & 255, (n >> 16) & 255]);
    const chunk = (t: string, d: Buffer) => {
      const l = Buffer.alloc(4);
      l.writeUInt32LE(d.length);
      return Buffer.concat([Buffer.from(t), l, d, Buffer.alloc(d.length % 2)]);
    };
    const still = await sharp({
      create: { width: w, height: h, channels: 3, background: '#f00' },
    })
      .webp({ lossless: true })
      .toBuffer();
    const frame = still.subarray(12); // its VP8L chunk
    const anmf = chunk(
      'ANMF',
      Buffer.concat([
        u24(0),
        u24(0),
        u24(w - 1),
        u24(h - 1),
        u24(100),
        Buffer.from([0]),
        frame,
      ]),
    );
    const body = Buffer.concat([
      Buffer.from('WEBP'),
      chunk(
        'VP8X',
        Buffer.concat([Buffer.from([0x02, 0, 0, 0]), u24(w - 1), u24(h - 1)]),
      ),
      chunk('ANIM', Buffer.alloc(6)),
      anmf,
      anmf,
    ]);
    const size = Buffer.alloc(4);
    size.writeUInt32LE(body.length);
    const anim = Buffer.concat([Buffer.from('RIFF'), size, body]);
    expect((await sharp(anim).metadata()).pages).toBe(2);
    await refused(anim, 'ANIMATED');
  });

  it('removes EXIF and GPS: the stored copy carries no metadata at all', async () => {
    const input = await jpegWithGps();
    const inMeta = await sharp(input).metadata();
    expect(inMeta.exif).toBeDefined(); // the test picture really has it
    expect(input.includes(Buffer.from('PrivateCamMaker'))).toBe(true);

    const out = await processTryOnImage(input);
    const meta = await sharp(out.data).metadata();
    expect(meta.format).toBe('jpeg');
    expect(meta.exif).toBeUndefined();
    expect(meta.icc).toBeUndefined();
    expect(meta.xmp).toBeUndefined();
    expect(meta.iptc).toBeUndefined();
    for (const s of ['PrivateCamMaker', 'SecretPhone', 'Jane Shopper', 'Exif'])
      expect(out.data.includes(Buffer.from(s))).toBe(false);
  });

  it('turns PNG (with alpha) and WebP into a JPEG within the size cap', async () => {
    const png = await processTryOnImage(await pngWithAlpha());
    expect((await sharp(png.data).metadata()).format).toBe('jpeg');
    expect((await sharp(png.data).metadata()).hasAlpha).toBe(false);
    const big = await sharp({
      create: { width: 3000, height: 4000, channels: 3, background: '#abc' },
    })
      .webp()
      .toBuffer();
    const w = await processTryOnImage(big);
    expect(Math.max(w.width, w.height)).toBe(TRY_ON_IMAGE_LIMITS.outLongEdge);
  });

  it('keeps only the processed copy - never the original upload', async () => {
    const input = await jpegWithGps();
    const s = await svc.store(OWNER, 'PERSON_INPUT', input);
    expect(files()).toEqual([stamped(s.key, clock)]);
    const kept = readFileSync(path.join(dir, stamped(s.key, clock)));
    expect(kept.equals(input)).toBe(false);
    expect(kept.includes(Buffer.from('PrivateCamMaker'))).toBe(false);
    // nothing anywhere under the root other than that one file
    const all = readdirSync(root, { recursive: true }) as string[];
    expect(all.map((x) => x.replace(/\\/g, '/')).sort()).toEqual([
      'private',
      `private/${stamped(s.key, clock)}`,
    ]);
  });

  it('leaves no file when the record cannot be written', async () => {
    redis.failSet = true;
    await expect(
      svc.store(OWNER, 'RESULT', await jpegWithGps()),
    ).rejects.toThrow('redis down');
    expect(files()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------

describe('records - owner, kind and end in Redis only; random names', () => {
  it('stores both kinds under random 256-bit names with a 30-minute default life', async () => {
    const a = await svc.store(OWNER, 'PERSON_INPUT', await jpegWithGps());
    const b = await svc.store(OWNER, 'RESULT', await webp());
    expect(a.key).toMatch(/^[0-9a-f]{64}$/);
    expect(b.key).not.toBe(a.key);
    expect(a.expiresAt.getTime() - clock).toBe(TRY_ON_MEDIA_TTL_MS);
    expect(TRY_ON_MEDIA_TTL_MS).toBe(30 * 60_000);
    const rec = JSON.parse(redis.map.get(`tryon:media:v1:${a.key}`)!.v);
    expect(rec).toEqual({
      o: OWNER,
      k: 'PERSON_INPUT',
      c: sec(clock),
      e: clock + TRY_ON_MEDIA_TTL_MS,
    });
    // the file carries its own created / expires stamps, nothing else
    expect(files()).toContain(stamped(a.key, clock));
    expect(redis.map.get(`tryon:media:v1:${a.key}`)!.exp).toBe(
      clock + TRY_ON_MEDIA_TTL_MS,
    );
    expect(files().join(' ')).not.toContain(OWNER);
  });

  it('refuses a life longer than 30 minutes or shorter than one', async () => {
    const img = await webp();
    await expect(
      svc.store(OWNER, 'RESULT', img, { ttlMs: TRY_ON_MEDIA_TTL_MS + 1 }),
    ).rejects.toThrow();
    await expect(
      svc.store(OWNER, 'RESULT', img, { ttlMs: 59_000 }),
    ).rejects.toThrow();
    await expect(
      svc.store(OWNER, 'SOMETHING' as 'RESULT', img),
    ).rejects.toThrow();
    await expect(svc.store('not-a-user', 'RESULT', img)).rejects.toThrow();
    expect(files()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------

describe('view links - short, HMAC, bound to the owner AND her session', () => {
  it('the owner reads her file through a valid link', async () => {
    const s = await svc.store(OWNER, 'PERSON_INPUT', await jpegWithGps());
    const link = (await svc.issuePreviewLink(OWNER, s.key))!;
    expect(link.expiresAt.getTime() - clock).toBeLessThanOrEqual(5 * 60_000);
    const got = await svc.readWithLink(OWNER, link.token);
    expect(got?.mime).toBe('image/jpeg');
    expect(
      got?.data.equals(readFileSync(path.join(dir, stamped(s.key, clock)))),
    ).toBe(true);
    expect(link.token).not.toContain(OWNER);
  });

  it('the same link in another account reads nothing; no link is issued to a non-owner', async () => {
    const s = await svc.store(OWNER, 'PERSON_INPUT', await jpegWithGps());
    const link = (await svc.issuePreviewLink(OWNER, s.key))!;
    expect(await svc.readWithLink(OTHER, link.token)).toBeNull();
    expect(await svc.issuePreviewLink(OTHER, s.key)).toBeNull();
    // the key alone is useless too
    expect(await svc.readWithLink(OTHER, s.key)).toBeNull();
    expect(await svc.readOwned(OTHER, s.key)).toBeNull();
  });

  it('an expired, altered or foreign-key link is refused', async () => {
    const s = await svc.store(OWNER, 'PERSON_INPUT', await jpegWithGps());
    const { token } = (await svc.issuePreviewLink(OWNER, s.key))!;
    const [key, exp, sig] = token.split('.');
    const flip = (x: string) => (x[0] === 'a' ? 'b' : 'a') + x.slice(1);
    expect(
      await svc.readWithLink(OWNER, `${key}.${Number(exp) + 600}.${sig}`),
    ).toBeNull();
    expect(
      await svc.readWithLink(OWNER, `${key}.${exp}.${flip(sig)}`),
    ).toBeNull();
    expect(
      await svc.readWithLink(OWNER, `${flip(key)}.${exp}.${sig}`),
    ).toBeNull();
    expect(await svc.readWithLink(OWNER, `${token}x`)).toBeNull();
    expect(await svc.readWithLink(OWNER, '')).toBeNull();
    expect(await svc.readWithLink(OWNER, undefined)).toBeNull();
    // signed with another secret
    expect(
      await svc.readWithLink(
        OWNER,
        signPreviewToken('x'.repeat(40), key, OWNER, Number(exp)),
      ),
    ).toBeNull();
    // still fine just before its end, refused at it
    clock = Number(exp) * 1000 - 1;
    expect(await svc.readWithLink(OWNER, token)).not.toBeNull();
    clock = Number(exp) * 1000;
    expect(await svc.readWithLink(OWNER, token)).toBeNull();
  });

  it('a link never outlives its file', async () => {
    const s = await svc.store(OWNER, 'RESULT', await webp(), { ttlMs: 90_000 });
    const link = (await svc.issuePreviewLink(OWNER, s.key))!;
    expect(link.expiresAt.getTime()).toBeLessThanOrEqual(s.expiresAt.getTime());
  });
});

// ---------------------------------------------------------------------------

describe('delete, expiry and clean-up', () => {
  it('deletes at once for the owner; a non-owner deletes nothing', async () => {
    const s = await svc.store(OWNER, 'PERSON_INPUT', await jpegWithGps());
    const { token } = (await svc.issuePreviewLink(OWNER, s.key))!;
    expect(await svc.delete(OTHER, s.key)).toBe(false);
    expect(files()).toEqual([stamped(s.key, clock)]);
    expect(await svc.delete(OWNER, s.key)).toBe(true);
    expect(files()).toEqual([]);
    expect(redis.map.size).toBe(0);
    expect(await svc.readWithLink(OWNER, token)).toBeNull();
    expect(await svc.delete(OWNER, s.key)).toBe(false); // idempotent
  });

  it('a delete that lands during a read wins (the bytes are not returned)', async () => {
    const s = await svc.store(OWNER, 'PERSON_INPUT', await jpegWithGps());
    const { token } = (await svc.issuePreviewLink(OWNER, s.key))!;
    let first = 0;
    redis.onGet = (key, n) => {
      if (!first) first = n;
      // between the read's first and second record check
      if (n === first + 1) redis.map.delete(key);
    };
    expect(await svc.readWithLink(OWNER, token)).toBeNull();
  });

  it('after 30 minutes the file is unreadable and the sweep removes it as expired', async () => {
    const s = await svc.store(OWNER, 'PERSON_INPUT', await jpegWithGps());
    clock += TRY_ON_MEDIA_TTL_MS - 1;
    expect(await svc.readOwned(OWNER, s.key)).not.toBeNull();
    expect(await svc.sweepOnce()).toEqual({ expired: 0, orphans: 0 });
    clock += 1;
    expect(await svc.readOwned(OWNER, s.key)).toBeNull();
    expect(await svc.issuePreviewLink(OWNER, s.key)).toBeNull();
    expect(await svc.sweepOnce()).toEqual({ expired: 1, orphans: 0 });
    expect(files()).toEqual([]);
  });

  it('a known expired file goes at the first pass after its end, even when younger than the grace', async () => {
    const s = await svc.store(OWNER, 'RESULT', await webp(), { ttlMs: 60_000 });
    expect(s.expiresAt.getTime()).toBe(clock + 60_000);
    clock += 59_999; // record still live
    expect(await svc.sweepOnce()).toEqual({ expired: 0, orphans: 0 });
    expect(files()).toEqual([stamped(s.key, clock - 59_999, 60_000)]);
    clock += 1; // 60 s old - under the 2-minute grace - but ended
    // Redis has dropped the record with its TTL
    expect(await redis.get(`tryon:media:v1:${s.key}`)).toBeNull();
    expect(await svc.sweepOnce()).toEqual({ expired: 1, orphans: 0 });
    expect(files()).toEqual([]);
  });

  it('an ended file whose record lingers loses both', async () => {
    const s = await svc.store(OWNER, 'RESULT', await webp(), { ttlMs: 60_000 });
    const rk = `tryon:media:v1:${s.key}`;
    redis.map.get(rk)!.exp = clock + 3_600_000; // a Redis that has not expired it yet
    clock += 60_000;
    expect(await svc.sweepOnce()).toEqual({ expired: 1, orphans: 0 });
    expect(files()).toEqual([]);
    expect(redis.map.has(rk)).toBe(false);
  });

  it('a file without a record aged 60 s stays; at 2 minutes it goes', async () => {
    // not ended (29 min left), no record: a write that died before its record
    const name = `${'a'.repeat(64)}.${sec(clock) - 60}.${sec(clock) - 60 + 1800}.jpg`;
    await fs.writeFile(path.join(dir, name), 'x');
    expect(await svc.sweepOnce()).toEqual({ expired: 0, orphans: 0 });
    clock += 59_000; // 119 s old
    expect(await svc.sweepOnce()).toEqual({ expired: 0, orphans: 0 });
    expect(files()).toEqual([name]);
    clock += 1_000; // 120 s old
    expect(await svc.sweepOnce()).toEqual({ expired: 0, orphans: 1 });
    expect(files()).toEqual([]);
  });

  it('a file without a record older than 2 minutes is removed (orphan, not expired)', async () => {
    const name = `${'d'.repeat(64)}.${sec(clock) - 600}.${sec(clock) - 600 + 1800}.jpg`;
    await fs.writeFile(path.join(dir, name), 'x');
    expect(await svc.sweepOnce()).toEqual({ expired: 0, orphans: 1 });
    expect(files()).toEqual([]);
  });

  it('a Redis restart never removes a new file at once', async () => {
    const created = clock;
    const s = await svc.store(OWNER, 'PERSON_INPUT', await jpegWithGps());
    clock += 5_000;
    redis.map.clear(); // Redis restarted without persistence: every record gone
    expect(await svc.readOwned(OWNER, s.key)).toBeNull(); // unreadable at once
    expect(await svc.sweepOnce()).toEqual({ expired: 0, orphans: 0 });
    clock = created + 60_000;
    expect(await svc.sweepOnce()).toEqual({ expired: 0, orphans: 0 });
    expect(files()).toEqual([stamped(s.key, created)]);
    clock = created + TRY_ON_ORPHAN_GRACE_MS;
    expect(await svc.sweepOnce()).toEqual({ expired: 0, orphans: 1 });
    expect(files()).toEqual([]);
  });

  it('the sweep does not need the file system clock: touching a file changes nothing', async () => {
    const s = await svc.store(OWNER, 'RESULT', await webp());
    const f = path.join(dir, stamped(s.key, clock));
    const ancient = new Date(clock - 24 * 3_600_000);
    await fs.utimes(f, ancient, ancient); // a backup tool, a copy, a read...
    redis.map.clear();
    expect(await svc.sweepOnce()).toEqual({ expired: 0, orphans: 0 });
    expect(files()).toEqual([stamped(s.key, clock)]);
  });

  it('.part files follow the grace; other names and impossible stamps are left alone', async () => {
    const live = await svc.store(OWNER, 'RESULT', await webp());
    const t = sec(clock);
    const youngPart = `${'b'.repeat(64)}.${t - 60}.${t - 60 + 1800}.jpg.part`;
    const oldPart = `${'c'.repeat(64)}.${t - 180}.${t - 180 + 1800}.jpg.part`;
    const strangers = [
      'README.txt',
      `${'e'.repeat(64)}.jpg`, // no stamps
      `${'f'.repeat(64)}.${t - 90_000}.${t - 3_600}.jpg`, // a 24 h life: not ours
      `${'1'.repeat(64)}.${t + 3_600}.${t + 3_660}.jpg`, // created in the future
    ];
    for (const n of [youngPart, oldPart, ...strangers])
      await fs.writeFile(path.join(dir, n), 'x');
    expect(await svc.sweepOnce()).toEqual({ expired: 0, orphans: 1 });
    expect(files()).toEqual(
      [stamped(live.key, clock), youngPart, ...strangers].sort(),
    );
  });
});

// ---------------------------------------------------------------------------

describe('the internal read route', () => {
  it('is SessionAuthGuard only (visitor 401, workspace tab 403) and one GET', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, TryOnMediaController)).toEqual([
      SessionAuthGuard,
    ]);
    const methods = Object.getOwnPropertyNames(
      TryOnMediaController.prototype,
    ).filter((m) => m !== 'constructor');
    expect(methods).toEqual(['view']);
    expect(Reflect.getMetadata('path', TryOnMediaController)).toBe(
      'try-on/media',
    );
  });

  function fakeRes() {
    const headers: Record<string, string> = {};
    const res = {
      headers,
      statusCode: 0,
      body: null as Buffer | null,
      setHeader(k: string, v: string) {
        headers[k.toLowerCase()] = v;
      },
      status(c: number) {
        res.statusCode = c;
        return res;
      },
      end(b: Buffer) {
        res.body = b;
      },
    };
    return res;
  }

  it('serves the owner with no-store and nosniff; 404 (with the same headers) for anyone else', async () => {
    const ctl = new TryOnMediaController(svc);
    const s = await svc.store(OWNER, 'PERSON_INPUT', await jpegWithGps());
    const { token } = (await svc.issuePreviewLink(OWNER, s.key))!;
    const ok = fakeRes();
    await ctl.view(token, { id: OWNER } as never, ok as never);
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store, private');
    expect(ok.headers['x-content-type-options']).toBe('nosniff');
    expect(ok.headers['content-type']).toBe('image/jpeg');
    expect(ok.body?.length).toBeGreaterThan(0);

    const no = fakeRes();
    await expect(
      ctl.view(token, { id: OTHER } as never, no as never),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(no.headers['cache-control']).toBe('no-store, private');
    expect(no.headers['x-content-type-options']).toBe('nosniff');
    expect(no.body).toBeNull();
  });
});

// ---------------------------------------------------------------------------

describe('privacy - no database, AuditLog, Outbox, notification or email; no ids in logs', () => {
  it('the service depends on Redis only, and the module imports only AuthModule', () => {
    expect(Reflect.getMetadata('design:paramtypes', TryOnMediaService)).toEqual(
      [RedisService],
    );
    const imports = Reflect.getMetadata(
      MODULE_METADATA.IMPORTS,
      TryOnMediaModule,
    ) as {
      name: string;
    }[];
    expect(imports.map((m) => m.name)).toEqual(['AuthModule']);
  });

  it('no source file of the private store reaches Prisma, audit, outbox, notifications or email', () => {
    const here = __dirname;
    for (const f of readdirSync(here).filter(
      (x) => x.endsWith('.ts') && !x.endsWith('.spec.ts'),
    )) {
      const src = readFileSync(path.join(here, f), 'utf8');
      const imports = src.match(/from '[^']+'/g) ?? [];
      for (const i of imports)
        expect(i).not.toMatch(/prisma|audit|outbox|notification|email|mail/i);
    }
  });

  it('logs carry no key, owner id or link through a full life', async () => {
    const lines: string[] = [];
    for (const lvl of ['log', 'warn', 'error', 'debug', 'verbose'] as const)
      jest
        .spyOn(Logger.prototype, lvl)
        .mockImplementation((...a: unknown[]) => {
          lines.push(a.map(String).join(' '));
        });
    const s = await svc.store(OWNER, 'PERSON_INPUT', await jpegWithGps());
    const { token } = (await svc.issuePreviewLink(OWNER, s.key))!;
    await svc.readWithLink(OWNER, token);
    const t = await svc.store(OTHER, 'RESULT', await webp());
    await svc.delete(OWNER, s.key);
    clock += TRY_ON_MEDIA_TTL_MS + TRY_ON_ORPHAN_GRACE_MS;
    await svc.sweepOnce();
    const text = lines.join('\n');
    expect(text).toContain('clean-up'); // the sweep did log - counts only
    for (const secret of [OWNER, OTHER, s.key, t.key, token, dir])
      expect(text).not.toContain(secret);
  });
});

// ---------------------------------------------------------------------------

describe('configuration - an explicit private folder, never a served one', () => {
  const env = (o: Record<string, string>) => o as NodeJS.ProcessEnv;
  const abs = (p: string) => path.join(os.tmpdir(), p);

  it('is off when neither setting is present', () => {
    expect(loadTryOnMediaConfig(env({}))).toBeNull();
  });

  it('refuses half a configuration, a relative path, a short or reused secret', () => {
    expect(() =>
      loadTryOnMediaConfig(env({ TRY_ON_MEDIA_DIR: abs('tm') })),
    ).toThrow();
    expect(() =>
      loadTryOnMediaConfig(env({ TRY_ON_MEDIA_PREVIEW_SECRET: SECRET })),
    ).toThrow();
    expect(() =>
      loadTryOnMediaConfig(
        env({ TRY_ON_MEDIA_DIR: 'tm', TRY_ON_MEDIA_PREVIEW_SECRET: SECRET }),
      ),
    ).toThrow(/absolute/);
    expect(() =>
      loadTryOnMediaConfig(
        env({
          TRY_ON_MEDIA_DIR: abs('tm'),
          TRY_ON_MEDIA_PREVIEW_SECRET: 'short',
        }),
      ),
    ).toThrow(/32/);
    expect(() =>
      loadTryOnMediaConfig(
        env({
          TRY_ON_MEDIA_DIR: abs('tm'),
          TRY_ON_MEDIA_PREVIEW_SECRET: SECRET,
          MEDIA_PREVIEW_SECRET: SECRET,
        }),
      ),
    ).toThrow(/differ/);
  });

  it('refuses a folder inside or around the merchant uploads, or under "public"', () => {
    const up = uploadsDir();
    expect(() =>
      loadTryOnMediaConfig(
        env({
          TRY_ON_MEDIA_DIR: path.join(up, 'try-on'),
          TRY_ON_MEDIA_PREVIEW_SECRET: SECRET,
        }),
      ),
    ).toThrow(/separate/);
    expect(() =>
      loadTryOnMediaConfig(
        env({
          TRY_ON_MEDIA_DIR: path.dirname(up),
          TRY_ON_MEDIA_PREVIEW_SECRET: SECRET,
        }),
      ),
    ).toThrow(/separate/);
    expect(() =>
      loadTryOnMediaConfig(
        env({
          TRY_ON_MEDIA_DIR: abs('web/public/tm'),
          TRY_ON_MEDIA_PREVIEW_SECRET: SECRET,
        }),
      ),
    ).toThrow(/public/);
    expect(
      loadTryOnMediaConfig(
        env({
          TRY_ON_MEDIA_DIR: abs('tm'),
          TRY_ON_MEDIA_PREVIEW_SECRET: SECRET,
        }),
      ),
    ).toEqual({ dir: abs('tm'), previewSecret: SECRET });
  });

  it('an unconfigured service stores nothing and reads nothing', async () => {
    const off = new TryOnMediaService(redis as unknown as RedisService);
    await expect(
      off.store(OWNER, 'RESULT', await webp()),
    ).rejects.toMatchObject({
      status: 503,
    });
    expect(await off.readWithLink(OWNER, 'x')).toBeNull();
    expect(await off.delete(OWNER, 'a'.repeat(64))).toBe(false);
    expect(await off.sweepOnce()).toEqual({ expired: 0, orphans: 0 });
  });
});

it('TryOnImageError carries only a reason code', () => {
  expect(new TryOnImageError('DIMENSIONS').message).toBe(
    'Try-on image refused: DIMENSIONS',
  );
});
