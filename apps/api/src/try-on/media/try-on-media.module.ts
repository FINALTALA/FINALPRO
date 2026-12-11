import { Module } from '@nestjs/common';
import { AuthModule } from '../../auth/auth.module';
import { TryOnMediaController } from './try-on-media.controller';
import { TryOnMediaService } from './try-on-media.service';

/**
 * «الوسائط الخاصة المؤقتة لتجربة الملابس» V2 - private, temporary try-on
 * media. Redis (global RedisModule) and the disk only: deliberately no
 * Prisma, Audit, Outbox, notification or email module here.
 */
@Module({
  imports: [AuthModule],
  controllers: [TryOnMediaController],
  providers: [TryOnMediaService],
  exports: [TryOnMediaService],
})
export class TryOnMediaModule {}
