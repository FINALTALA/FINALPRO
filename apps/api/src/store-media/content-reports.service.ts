import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { AuditLogService } from '../audit/audit-log.service';
import { PrismaService } from '../prisma/prisma.service';
import { ContentReactionsService } from './content-reactions.service';
import { CreateContentReportDto } from './dto/content.dto';

/**
 * «ريلز المتجر» / «قصص المتجر» (2026-11-26): a shopper reports a reel or a
 * story to the platform team (PENDING; the platform's decision screen comes
 * later - the row, its CHECKs and its audit are ready for it). One report
 * per shopper per item; only a public item can be reported.
 */
@Injectable()
export class ContentReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reactions: ContentReactionsService,
    private readonly auditLog: AuditLogService,
  ) {}

  async create(
    userId: string,
    dto: CreateContentReportDto,
    correlationId?: string,
  ) {
    if (!!dto.reel_id === !!dto.story_id) {
      throw new BadRequestException({
        code: 'REPORT_TARGET_REQUIRED',
        message: 'Report exactly one reel or one story',
      });
    }
    const note = dto.note?.trim() || null;
    if (dto.reason === 'OTHER' && (note?.length ?? 0) < 10) {
      throw new BadRequestException({
        code: 'REPORT_NOTE_REQUIRED',
        message: 'Write the reason (at least 10 characters)',
      });
    }
    const kind = dto.reel_id ? 'reel' : 'story';
    const id = (dto.reel_id ?? dto.story_id)!;
    await this.reactions.requireTarget(kind, id);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const report = await tx.contentReport.create({
          data: {
            reporterId: userId,
            reason: dto.reason,
            note,
            ...(kind === 'reel' ? { reelId: id } : { storyId: id }),
          },
        });
        await this.auditLog.record(
          {
            actorId: userId,
            correlationId,
            action: 'content_report.created',
            entityType: 'ContentReport',
            entityId: report.id,
            afterState: { target: kind, target_id: id, reason: dto.reason },
          },
          tx,
        );
        return { id: report.id, status: report.status };
      });
    } catch (err) {
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        throw new ConflictException({
          code: 'ALREADY_REPORTED',
          message: 'You already reported this',
        });
      }
      throw err;
    }
  }
}
