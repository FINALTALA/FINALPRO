import { Injectable, Logger, OnModuleInit } from '@nestjs/common';

/**
 * ⚠ OPEN-004: no SMS/OTP provider is selected yet - a code is never really
 * sent, and the API never pretends it was.
 *
 * «أمان حساب المتسوقة» (2026-12-04): the code (and the full phone number)
 * reach the log ONLY through the development fallback, switched on
 * explicitly with `OTP_DEV_LOG=1` on a development / review API. Under
 * NODE_ENV=production that switch is refused at start-up (the API does not
 * boot), and without it any environment logs only that a code could not be
 * delivered, with the number masked (last 4 digits) and no code at all.
 * When OPEN-004 resolves, a real provider goes here behind the same
 * `sendOtp()` interface, gated on SMS_PROVIDER.
 */
export function otpDevLogEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.OTP_DEV_LOG !== '1') return false;
  if (env.NODE_ENV === 'production') {
    throw new Error(
      'OTP_DEV_LOG=1 is a development / review switch only - refused under NODE_ENV=production (OTP codes must never reach a production log)',
    );
  }
  return true;
}

/** «0598800417» -> «******0417»: enough to tell numbers apart in a log. */
export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  return `******${digits.slice(-4)}`;
}

@Injectable()
export class SmsService implements OnModuleInit {
  private readonly logger = new Logger(SmsService.name);

  /** Refuses to start a production API with the development switch on. */
  onModuleInit(): void {
    otpDevLogEnabled();
  }

  sendOtp(phone: string, code: string, expiresAt: Date): Promise<void> {
    if (process.env.SMS_PROVIDER) {
      throw new Error(
        `SMS_PROVIDER is set to "${process.env.SMS_PROVIDER}" but no real provider integration exists yet (OPEN-004) - refusing to silently fall back and claim delivery`,
      );
    }
    if (otpDevLogEnabled()) {
      this.logger.warn(
        `[SMS-FALLBACK, OPEN-004, development only] OTP for ${phone}: ${code} (expires ${expiresAt.toISOString()})`,
      );
      return Promise.resolve();
    }
    this.logger.warn(
      `[SMS-NOT-SENT, OPEN-004] a verification code for ${maskPhone(phone)} was not delivered - no SMS provider is configured`,
    );
    return Promise.resolve();
  }
}
