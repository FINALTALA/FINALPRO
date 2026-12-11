import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Post,
  Req,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import * as bcrypt from 'bcryptjs';
import { Request } from 'express';
import { Prisma } from '../../generated/prisma/client';
import { AuditLogService } from '../audit/audit-log.service';
import { EmailService } from '../email/email.service';
import { identityEmails } from '../email/identity-emails';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { acceptedPublishedVersions, recordAcceptances } from '../legal/legal';
import { CurrentUser } from './current-user.decorator';
import {
  EmailLoginDto,
  EmailOnlyDto,
  EmailPasswordResetConfirmDto,
  EmailRegisterDto,
  EmailSignupVerifyDto,
  EmailSetConfirmDto,
  EmailSetRequestDto,
} from './dto/email-auth.dto';
import {
  EmailCodeCheck,
  EmailCodesService,
  normalizeEmail,
} from './email-codes.service';
import { hitEmailLimit } from './email-rate-limit';
import { loginRateLimitPerMinute } from './login-rate-limit';
import { AuthenticatedUser, SessionAuthGuard } from './session-auth.guard';
import { SessionService } from './session.service';
import { WorkspaceNeutral } from './workspace-session';

/** The one answer to every code request, whatever happened behind it. */
const CODE_REQUESTED = {
  status: 'CODE_REQUESTED',
  message:
    'If this address can receive a code, one has been sent. It expires in 10 minutes.',
} as const;

/** A bcrypt hash compared when there is no account, so a missing account costs the same time. */
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);

function throwForCodeFailure(
  reason: Extract<EmailCodeCheck, { ok: false }>['reason'],
): never {
  switch (reason) {
    case 'expired':
      throw new ConflictException({
        code: 'EMAIL_CODE_EXPIRED',
        message: 'This code has expired - ask for a new one',
      });
    case 'too_many_attempts':
      throw new HttpException(
        {
          code: 'EMAIL_CODE_TOO_MANY_ATTEMPTS',
          message: 'Too many wrong tries for this code - ask for a new one',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    default:
      throw new BadRequestException({
        code: 'EMAIL_CODE_INVALID',
        message: 'This code is not valid',
      });
  }
}

/**
 * «هوية البريد وتأكيد الحساب - المرحلة الأولى» (2026-12-09): the email is
 * the sign-in identity of every NEW account.
 *
 *  - sign-up: email + password, then a code to that address - the account
 *    exists only once the code is confirmed (an unproven address never
 *    takes anyone's identity);
 *  - sign-in: a VERIFIED email + password (no code at sign-in);
 *  - forgotten password and adding / changing the email: a code by email.
 *
 * Accounts from before keep their phone + password sign-in (POST
 * /auth/login, unchanged); once signed in, they add and confirm an email
 * here (POST /auth/email/set/*).
 *
 * Never revealed: whether an address has an account (every code request
 * answers CODE_REQUESTED, sends in the background, and counts against the
 * same per-address limit). Never stored or logged: a code (only its
 * salted hash), a message body, or an address in the audit trail.
 * Limits: per IP (@Throttle) and per address (hitEmailLimit).
 */
@Controller('auth/email')
export class EmailAuthController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly codes: EmailCodesService,
    private readonly email: EmailService,
    private readonly sessions: SessionService,
    private readonly auditLog: AuditLogService,
    private readonly redis: RedisService,
  ) {}

  private verifiedUser(email: string) {
    return this.prisma.user.findFirst({
      where: { emailNormalized: email, emailVerifiedAt: { not: null } },
    });
  }

  private session(user: {
    id: string;
    phone: string | null;
    phoneVerifiedAt: Date | null;
    sessionVersion: number;
  }) {
    return this.sessions.create({
      userId: user.id,
      phone: user.phone,
      phoneVerifiedAt: user.phoneVerifiedAt?.toISOString() ?? null,
      sessionVersion: user.sessionVersion,
    });
  }

  // ---------------------------------------------------------------- sign-up

  /**
   * Step 1: email + password -> a code to that address. When the address
   * already has an account NOTHING happens - no code, no pending sign-up,
   * no email of any kind - and the answer is the very same CODE_REQUESTED
   * (the password is still hashed, so the timing matches too).
   */
  @Post('register')
  @HttpCode(202)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async register(@Body() dto: EmailRegisterDto) {
    const email = normalizeEmail(dto.email);
    await hitEmailLimit(this.redis, 'request', email);
    const passwordHash = await bcrypt.hash(dto.password, 10);
    if (await this.verifiedUser(email)) return CODE_REQUESTED;
    const { code, minutes } = await this.codes.issue({
      purpose: 'SIGNUP',
      email,
      emailDisplay: dto.email.trim(),
      passwordHash,
    });
    this.email.sendInBackground(
      identityEmails.signupCode(email, code, minutes),
    );
    return CODE_REQUESTED;
  }

  /** A new code for a sign-up still waiting for its code (the chosen password is kept). */
  @Post('register/resend')
  @HttpCode(202)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async resendSignup(@Body() dto: EmailOnlyDto) {
    const email = normalizeEmail(dto.email);
    await hitEmailLimit(this.redis, 'request', email);
    const pending = await this.codes.latestPending({
      purpose: 'SIGNUP',
      email,
    });
    if (pending?.passwordHash && !(await this.verifiedUser(email))) {
      const { code, minutes } = await this.codes.issue({
        purpose: 'SIGNUP',
        email,
        emailDisplay: pending.emailDisplay,
        passwordHash: pending.passwordHash,
      });
      this.email.sendInBackground(
        identityEmails.signupCode(email, code, minutes),
      );
    }
    return CODE_REQUESTED;
  }

  /** Step 2: the code -> the account exists, with a verified email, signed in. */
  @Post('register/verify')
  @HttpCode(201)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async verifySignup(@Body() dto: EmailSignupVerifyDto, @Req() req: Request) {
    const email = normalizeEmail(dto.email);
    await hitEmailLimit(this.redis, 'verify', email);
    // Validate before consuming the code, so a form that is stale or missing
    // consent can be corrected without requesting another email code.
    const acceptedVersions = acceptedPublishedVersions(dto);
    let user;
    try {
      user = await this.prisma.$transaction(async (tx) => {
        const check = await this.codes.checkAndConsume(
          { purpose: 'SIGNUP', email },
          dto.code,
          tx,
        );
        if (check.ok === false) {
          return { ok: false as const, reason: check.reason };
        }
        // the address was proven by someone else in the meantime: the
        // same answer as a wrong code (nothing about that account)
        const taken = await tx.user.findFirst({
          where: { emailNormalized: email },
          select: { id: true },
        });
        if (taken || !check.row.passwordHash) {
          return { ok: false as const, reason: 'invalid' as const };
        }
        const now = new Date();
        const created = await tx.user.create({
          data: {
            phone: null,
            passwordHash: check.row.passwordHash,
            email: check.row.emailDisplay,
            emailNormalized: email,
            emailVerifiedAt: now,
          },
        });
        await tx.customerProfile.create({ data: { userId: created.id } });
        await this.auditLog.record(
          {
            correlationId: req.correlationId,
            action: 'user.registered_with_email',
            entityType: 'User',
            entityId: created.id,
          },
          tx,
        );
        const accepted = await recordAcceptances(
          tx,
          created.id,
          acceptedVersions,
        );
        await this.auditLog.record(
          {
            actorId: created.id,
            correlationId: req.correlationId,
            action: 'user.legal_accepted',
            entityType: 'User',
            entityId: created.id,
            afterState: { source: 'email_signup', accepted },
          },
          tx,
        );
        return { ok: true as const, created };
      });
    } catch (err) {
      // the unique index lost a race with another sign-up of this address
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throwForCodeFailure('invalid');
      }
      throw err;
    }
    // a wrong / expired code keeps its attempt count (recorded above)
    if (!user.ok) throwForCodeFailure(user.reason);
    return {
      session_token: await this.session(user.created),
      user: {
        id: user.created.id,
        email: user.created.email,
        email_verified: true,
      },
    };
  }

  // ---------------------------------------------------------------- sign-in

  @Post('login')
  @HttpCode(200)
  @Throttle({
    default: { limit: () => loginRateLimitPerMinute(), ttl: 60_000 },
  })
  async login(@Body() dto: EmailLoginDto, @Req() req: Request) {
    const email = normalizeEmail(dto.email);
    const user = await this.verifiedUser(email);
    const matches = await bcrypt.compare(
      dto.password,
      user?.passwordHash ?? DUMMY_HASH,
    );
    if (!user || !matches) {
      // A sign-up still waiting for its code: said only to someone who
      // knows its password (so it reveals nothing to anyone else).
      if (!user) {
        const pending = await this.codes.latestPending({
          purpose: 'SIGNUP',
          email,
        });
        if (
          pending?.passwordHash &&
          (await bcrypt.compare(dto.password, pending.passwordHash))
        ) {
          throw new ForbiddenException({
            code: 'EMAIL_NOT_VERIFIED',
            message:
              'This email is not confirmed yet - enter the code sent to it, or ask for a new one',
          });
        }
      }
      throw new BadRequestException({
        code: 'INVALID_CREDENTIALS',
        message: 'Email or password is incorrect',
      });
    }
    if (user.deactivatedAt !== null) {
      throw new ForbiddenException({
        code: 'ACCOUNT_DEACTIVATED',
        message:
          'This account is deactivated - use the reactivation flow to restore it',
      });
    }
    // VIA phase 3: a platform suspension - the same refusal as the phone
    // sign-in (SessionService.create also refuses it on every other path).
    if (user.suspendedAt !== null) {
      throw new ForbiddenException({
        code: 'ACCOUNT_SUSPENDED',
        message: 'This account is suspended by the platform',
      });
    }
    const token = await this.session(user);
    await this.auditLog.record({
      actorId: user.id,
      correlationId: req.correlationId,
      action: 'user.login',
      entityType: 'User',
      entityId: user.id,
      afterState: { method: 'email' },
    });
    return { session_token: token };
  }

  // ------------------------------------------------------ forgotten password

  @Post('password/reset-request')
  @HttpCode(202)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async passwordResetRequest(@Body() dto: EmailOnlyDto) {
    const email = normalizeEmail(dto.email);
    await hitEmailLimit(this.redis, 'request', email);
    const user = await this.verifiedUser(email);
    if (user && user.deactivatedAt === null) {
      const { code, minutes } = await this.codes.issue({
        purpose: 'PASSWORD_RESET',
        email,
        emailDisplay: user.email ?? email,
        userId: user.id,
      });
      this.email.sendInBackground(
        identityEmails.passwordResetCode(email, code, minutes),
      );
    }
    return CODE_REQUESTED;
  }

  /** The code + a new password: every other session ends, a new one starts. */
  @Post('password/reset-confirm')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async passwordResetConfirm(
    @Body() dto: EmailPasswordResetConfirmDto,
    @Req() req: Request,
  ) {
    const email = normalizeEmail(dto.email);
    await hitEmailLimit(this.redis, 'verify', email);
    const passwordHash = await bcrypt.hash(dto.new_password, 10);
    const result = await this.prisma.$transaction(async (tx) => {
      const check = await this.codes.checkAndConsume(
        { purpose: 'PASSWORD_RESET', email },
        dto.code,
        tx,
      );
      if (check.ok === false) {
        return { ok: false as const, reason: check.reason };
      }
      const updated = await tx.user.update({
        where: { id: check.row.userId! },
        data: { passwordHash, sessionVersion: { increment: 1 } },
      });
      await this.auditLog.record(
        {
          actorId: updated.id,
          correlationId: req.correlationId,
          action: 'user.password_reset',
          entityType: 'User',
          entityId: updated.id,
          afterState: { method: 'email' },
        },
        tx,
      );
      return { ok: true as const, updated };
    });
    if (!result.ok) throwForCodeFailure(result.reason);
    await this.sessions.revokeAllForUser(result.updated.id);
    return { session_token: await this.session(result.updated) };
  }

  // ------------------------------------- adding / changing the account email

  /** The signed-in account's email state (an older phone account may have none). */
  @Get('status')
  @WorkspaceNeutral()
  @UseGuards(SessionAuthGuard)
  async status(@CurrentUser() current: AuthenticatedUser) {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: current.id },
      select: { email: true, emailVerifiedAt: true, phone: true },
    });
    const pending = await this.codes.latestPending({
      purpose: 'EMAIL_SET',
      userId: current.id,
    });
    return {
      email: user.emailVerifiedAt ? user.email : null,
      email_verified: user.emailVerifiedAt !== null,
      /** an older phone account must add and confirm an email */
      needs_email: user.emailVerifiedAt === null,
      has_phone_sign_in: user.phone !== null,
      pending_email:
        pending && pending.expiresAt.getTime() > Date.now()
          ? pending.emailDisplay
          : null,
    };
  }

  /** The new address + the current password -> a code to the new address. */
  @Post('set/request')
  @HttpCode(202)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @WorkspaceNeutral()
  @UseGuards(SessionAuthGuard)
  async setRequest(
    @CurrentUser() current: AuthenticatedUser,
    @Body() dto: EmailSetRequestDto,
  ) {
    const email = normalizeEmail(dto.email);
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: current.id },
    });
    if (!(await bcrypt.compare(dto.current_password, user.passwordHash))) {
      throw new BadRequestException({
        code: 'PASSWORD_INCORRECT',
        message: 'The current password is incorrect',
      });
    }
    if (user.emailVerifiedAt && user.emailNormalized === email) {
      throw new BadRequestException({
        code: 'EMAIL_UNCHANGED',
        message: 'This is already your email',
      });
    }
    await hitEmailLimit(this.redis, 'request', email);
    const owner = await this.verifiedUser(email);
    try {
      if (owner) {
        // the address is someone else's: they are told, nothing changes
        // (the same answer here - no account is revealed)
        await this.email.send(identityEmails.addressInUseNotice(email));
      } else {
        const { code, minutes } = await this.codes.issue({
          purpose: 'EMAIL_SET',
          email,
          emailDisplay: dto.email.trim(),
          userId: user.id,
        });
        await this.email.send(
          identityEmails.emailSetCode(email, code, minutes),
        );
      }
    } catch {
      throw new ServiceUnavailableException({
        code: 'EMAIL_NOT_SENT',
        message: 'The email could not be sent right now - try again later',
      });
    }
    return CODE_REQUESTED;
  }

  /** The code -> the account's email is the new, verified one; the old verified address is told. */
  @Post('set/confirm')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @WorkspaceNeutral()
  @UseGuards(SessionAuthGuard)
  async setConfirm(
    @CurrentUser() current: AuthenticatedUser,
    @Body() dto: EmailSetConfirmDto,
    @Req() req: Request,
  ) {
    const before = await this.prisma.user.findUniqueOrThrow({
      where: { id: current.id },
      select: { emailNormalized: true, emailVerifiedAt: true },
    });
    const pending = await this.codes.latestPending({
      purpose: 'EMAIL_SET',
      userId: current.id,
    });
    if (pending) await hitEmailLimit(this.redis, 'verify', pending.email);
    let result;
    try {
      result = await this.prisma.$transaction(async (tx) => {
        const check = await this.codes.checkAndConsume(
          { purpose: 'EMAIL_SET', userId: current.id },
          dto.code,
          tx,
        );
        if (check.ok === false) {
          return { ok: false as const, reason: check.reason };
        }
        const updated = await tx.user.update({
          where: { id: current.id },
          data: {
            email: check.row.emailDisplay,
            emailNormalized: check.row.email,
            emailVerifiedAt: new Date(),
          },
        });
        await this.auditLog.record(
          {
            actorId: current.id,
            correlationId: req.correlationId,
            action: before.emailVerifiedAt
              ? 'user.email_changed'
              : 'user.email_added',
            entityType: 'User',
            entityId: current.id,
          },
          tx,
        );
        return { ok: true as const, updated };
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException({
          code: 'EMAIL_UNAVAILABLE',
          message: 'This email can no longer be used - choose another one',
        });
      }
      throw err;
    }
    if (!result.ok) throwForCodeFailure(result.reason);
    if (
      before.emailVerifiedAt &&
      before.emailNormalized &&
      before.emailNormalized !== result.updated.emailNormalized
    ) {
      this.email.sendInBackground(
        identityEmails.emailChangedNotice(before.emailNormalized),
      );
    }
    return {
      email: result.updated.email,
      email_verified: true,
    };
  }
}
