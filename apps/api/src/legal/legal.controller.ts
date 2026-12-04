import {
  Body,
  Controller,
  Get,
  HttpCode,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { AuditLogService } from '../audit/audit-log.service';
import { CurrentUser } from '../auth/current-user.decorator';
import {
  AuthenticatedUser,
  SessionAuthGuard,
} from '../auth/session-auth.guard';
import { PrismaService } from '../prisma/prisma.service';
import { AcceptLegalDto } from './accept-legal.dto';
import {
  acceptedPublishedVersions,
  currentLegalVersions,
  DOCUMENT_PAGES,
  missingAcceptances,
  recordAcceptances,
} from './legal';

/** A published document as the pages see it; null when not published. */
function published(version: string | null, url: string) {
  return version === null ? null : { version, url };
}

/**
 * «الموافقة على الشروط والخصوصية» (2026-12-04): the current PUBLISHED
 * versions (public - a visitor about to register needs them; a document
 * that is not published is null and is never shown) and a shopper's own
 * acceptances. The registration form and the checkout send these
 * versions; the server refuses a stale one.
 */
@Controller('legal')
export class LegalController {
  @Get('current')
  current() {
    const v = currentLegalVersions();
    return {
      terms: published(v.TERMS, DOCUMENT_PAGES.TERMS),
      privacy: published(v.PRIVACY, DOCUMENT_PAGES.PRIVACY),
    };
  }
}

/**
 * Her own acceptances only (there is no id to name another account). A
 * shopping route: refused inside a store / platform workspace
 * (SHOPPING_REQUIRED).
 */
@Controller('customers/me/legal-acceptances')
@UseGuards(SessionAuthGuard)
export class CustomerLegalController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditLog: AuditLogService,
  ) {}

  @Get()
  async mine(@CurrentUser() user: AuthenticatedUser) {
    const v = currentLegalVersions();
    const missing = await missingAcceptances(this.prisma, user.id);
    const doc = (d: 'TERMS' | 'PRIVACY') =>
      v[d] === null
        ? null
        : {
            current_version: v[d],
            accepted: !missing.includes(d),
            url: DOCUMENT_PAGES[d],
          };
    return {
      required: missing.length > 0,
      terms: doc('TERMS'),
      privacy: doc('PRIVACY'),
    };
  }

  /** Accept the CURRENT versions of every published document (each box ticked by her). */
  @Post()
  @HttpCode(200)
  async accept(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: AcceptLegalDto,
    @Req() req: Request,
  ) {
    const versions = acceptedPublishedVersions(dto);
    await this.prisma.$transaction(async (tx) => {
      const recorded = await recordAcceptances(tx, user.id, versions);
      await this.auditLog.record(
        {
          actorId: user.id,
          correlationId: req.correlationId,
          action: 'user.legal_accepted',
          entityType: 'User',
          entityId: user.id,
          // which versions, never the documents' text
          afterState: { source: 'prompt', accepted: recorded },
        },
        tx,
      );
    });
    return this.mine(user);
  }
}
