import { Logger } from '@nestjs/common';
import { maskPhone, otpDevLogEnabled, SmsService } from './sms.service';

describe('SmsService - OTP never in a production log (2026-12-04)', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
    jest.restoreAllMocks();
  });

  it('the development fallback needs OTP_DEV_LOG=1, and is refused under production', () => {
    expect(otpDevLogEnabled({})).toBe(false);
    expect(
      otpDevLogEnabled({ OTP_DEV_LOG: '1', NODE_ENV: 'development' }),
    ).toBe(true);
    expect(() =>
      otpDevLogEnabled({ OTP_DEV_LOG: '1', NODE_ENV: 'production' }),
    ).toThrow(/refused under NODE_ENV=production/);
  });

  it('without the switch: no code and only the last 4 digits are logged', async () => {
    delete process.env.OTP_DEV_LOG;
    delete process.env.SMS_PROVIDER;
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    await new SmsService().sendOtp('+970598800417', '482913', new Date());
    const line = String(warn.mock.calls[0][0]);
    expect(line).not.toContain('482913');
    expect(line).not.toContain('0598800417');
    expect(line).toContain(maskPhone('+970598800417'));
  });

  it('with the switch on a review API: the code is logged for testing', async () => {
    process.env.OTP_DEV_LOG = '1';
    process.env.NODE_ENV = 'development';
    delete process.env.SMS_PROVIDER;
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    await new SmsService().sendOtp('+970598800417', '482913', new Date());
    expect(String(warn.mock.calls[0][0])).toContain('482913');
  });

  it('a production API with the switch does not start', () => {
    process.env.OTP_DEV_LOG = '1';
    process.env.NODE_ENV = 'production';
    expect(() => new SmsService().onModuleInit()).toThrow();
  });
});
