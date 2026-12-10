import { HttpException, HttpStatus } from '@nestjs/common';
import { createHash } from 'crypto';
import { RedisService } from '../redis/redis.service';

/**
 * «هوية البريد»: per-ADDRESS limits (the per-IP ones are the routes'
 * @Throttle). Counted for every address alike - registered or not - so a
 * refusal says nothing about whether an account exists. The key holds a
 * hash of the address, never the address.
 */
export const EMAIL_LIMITS = {
  /** codes sent to one address */
  request: { max: 3, windowSeconds: 15 * 60 },
  /** code checks for one address */
  verify: { max: 10, windowSeconds: 15 * 60 },
} as const;

export async function hitEmailLimit(
  redis: RedisService,
  kind: keyof typeof EMAIL_LIMITS,
  email: string,
): Promise<void> {
  const { max, windowSeconds } = EMAIL_LIMITS[kind];
  const key = `email_rl:${kind}:${createHash('sha256').update(email).digest('hex')}`;
  const count = await redis.incr(key);
  if (count === 1) await redis.expire(key, windowSeconds);
  if (count > max) {
    throw new HttpException(
      {
        code: 'EMAIL_RATE_LIMITED',
        message: 'Too many requests for this email address - try again later',
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
