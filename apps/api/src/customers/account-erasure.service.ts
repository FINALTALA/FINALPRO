import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { unlink } from 'fs/promises';
import { Prisma } from '../../generated/prisma/client';
import { SessionService } from '../auth/session.service';
import { ACTOR_SNAPSHOT_KEY } from '../audit/audit-actor-context';
import { erasedPhonePlaceholder } from '../common/account-erasure';
import { PeriodicTask } from '../common/periodic-task.util';
import { lockCustomerCheckout } from '../checkout/reservation-customer-lock.util';
import {
  lockReservationRowIfExists,
  releaseReservationItemHolds,
} from '../checkout/stock-lock.util';
import {
  lockCustomerAccountState,
  lockVendorRowsSorted,
} from '../common/customer-account-lock.util';
import { FeatureFlagsService } from '../feature-flags/feature-flags.service';
import { PrismaService } from '../prisma/prisma.service';
import { reviewMediaPath } from '../reviews/review-media.util';

/** How often the sweep looks for accounts past their recovery window. */
const DEFAULT_INTERVAL_MS = 60 * 60 * 1000;
/** The most accounts one tick erases (the rest wait for the next tick). */
const BATCH = 50;
/** What an erased audit entry keeps instead of its before / after state. */
const ERASED_STATE = { erased: true } as Prisma.InputJsonValue;
/** Her free text where a value must stay (a NOT NULL / length rule). */
const REDACTED_TEXT = '—';
/** The same, where at least 10 characters are required. */
const REDACTED_REPORT_NOTE = 'نص محذوف (حساب محذوف)';

export type ErasureOutcome = 'erased' | 'not_due' | 'blocked_last_owner';

/**
 * «أمان حساب المتسوقة ودورة إغلاقه» (2026-12-04): the final erasure of an
 * account whose recovery window is over. Behind `account_erasure_sweep_enabled`
 * (off by default). ONLY accounts closed under this policy are ever erased -
 * those with `erasureEligibleAt` (set at deactivation, cleared by a
 * reactivation); an account deactivated before this release has none and is
 * never touched here.
 *
 * KEPT, detached from any live account (the user row stays as a tombstone
 * with no personal data, so every reference holds): orders, their lines and
 * prices, payments, refunds, returns (their codes, statuses and decisions),
 * stock movements, the rating of her reviews (the store / product averages),
 * and the audit log as technical entries.
 *
 * REMOVED or BLANKED, in one transaction per account:
 *  - the phone (a non-phone placeholder - the number can register a new
 *    account), password (unusable), the phone's verified date, the profile
 *    name, every session, her OTP codes and her own idempotency records;
 *  - the email identity: the address, its normalised form and its verified
 *    date (the address can register a NEW account; it no longer signs in,
 *    resets or changes anything of this one), her email codes, and every
 *    email still queued for her (email_outbox) - none is sent afterwards;
 *  - addresses: one no order used is deleted; one an order used is kept as
 *    an EMPTY row (no name, landmark, phones, zone; position 0,0; archived) -
 *    orders point at it (onDelete: Restrict). NOTE: when «تأكيد الطلب»
 *    (orders keep their own copy of the delivery address) is merged, this
 *    erasure MUST also blank that copy on her orders - not done here, the
 *    columns do not exist on this branch;
 *  - her free text: order notes, her «لم يصلني» reason, cancellation reasons
 *    on her orders, her reschedule notes, return notes and photo links, the
 *    text of her review reports and content reports; her reviews keep the
 *    rating only (text blanked, every earlier revision deleted, photos
 *    deleted with their files) and show «مستخدمة سابقة»;
 *  - the audit log: entries she made as a shopper, and entries about her
 *    account, addresses, reviews, returns and checkout holds -> {erased:
 *    true} (who / what / when stay); entries of her work for a store keep
 *    their state, her name removed from the actor snapshot; her «لم يصلني»
 *    text removed from the outbox events of her orders;
 *  - cart, any leftover checkout hold (released), saves (products and
 *    reels), follows, reactions, restock requests, alert preferences,
 *    notifications, undelivered fan-out targets;
 *  - store memberships: an employee's is suspended, a co-owner's removed
 *    (owners cannot be SUSPENDED in the database), so she no longer counts
 *    as an active member. If she is the LAST active owner of a store
 *    that is not closed, the erasure is NOT done (logged, retried next tick)
 *    - a store is never left without an active owner.
 * One audit entry `user.erased` (no personal data) records it. An erased
 * account is never reactivated (AuthController checks erasedAt).
 */
@Injectable()
export class AccountErasureService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AccountErasureService.name);
  private readonly task = new PeriodicTask(
    Number(process.env.ACCOUNT_ERASURE_SWEEP_INTERVAL_MS) ||
      DEFAULT_INTERVAL_MS,
    async () => {
      await this.runOnce();
    },
    (err) => this.logger.error(`account erasure sweep failed: ${String(err)}`),
    'AccountErasureSweep',
  );

  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: SessionService,
    private readonly flags: FeatureFlagsService,
  ) {}

  onModuleInit(): void {
    this.task.start();
  }

  onModuleDestroy(): void {
    this.task.stop();
  }

  /** Erases every eligible account whose time has come; returns how many. */
  async runOnce(now = new Date()): Promise<number> {
    if (!(await this.flags.isEnabled('account_erasure_sweep_enabled'))) {
      return 0;
    }
    const due = await this.prisma.user.findMany({
      where: {
        erasureEligibleAt: { lte: now },
        deactivatedAt: { not: null },
        erasedAt: null,
      },
      select: { id: true },
      orderBy: { erasureEligibleAt: 'asc' },
      take: BATCH,
    });
    let erased = 0;
    for (const { id } of due) {
      try {
        const outcome = await this.erase(id, now);
        if (outcome === 'erased') erased++;
        if (outcome === 'blocked_last_owner') {
          this.logger.warn(
            `account ${id} not erased: it is the last active owner of a store - an administrator must decide`,
          );
        }
      } catch (err) {
        // one account failing never stops the others; retried next tick
        this.logger.error(`erasing account ${id} failed: ${String(err)}`);
      }
    }
    return erased;
  }

  async erase(userId: string, now = new Date()): Promise<ErasureOutcome> {
    const profile = await this.prisma.customerProfile.findUnique({
      where: { userId },
      select: { id: true },
    });
    const mediaFiles: { reviewId: string; fileName: string }[] = [];
    const outcome = await this.prisma.$transaction(
      async (tx): Promise<ErasureOutcome> => {
        // the checkout lock takes the account row first (the same order as
        // reactivation and checkout), then her reservation lock
        if (profile) await lockCustomerCheckout(tx, profile.id);
        else await lockCustomerAccountState(tx, userId);
        const user = await tx.user.findUniqueOrThrow({
          where: { id: userId },
        });
        if (
          user.erasedAt !== null ||
          user.deactivatedAt === null ||
          user.erasureEligibleAt === null ||
          user.erasureEligibleAt > now
        ) {
          return 'not_due'; // reactivated meanwhile, or already done
        }

        // checkout holds (rows before vendors, the global lock order)
        const reservations = profile
          ? await tx.checkoutReservation.findMany({
              where: { customerId: profile.id },
              select: { id: true },
              orderBy: { id: 'asc' },
            })
          : [];
        for (const r of reservations) {
          await lockReservationRowIfExists(tx, r.id);
        }

        // store memberships: never leave a store without an active owner
        const memberships = await tx.vendorUser.findMany({
          where: { userId },
          select: { id: true, vendorId: true, role: true, status: true },
        });
        const ownedActive = memberships.filter(
          (m) => m.role === 'OWNER' && m.status === 'ACTIVE',
        );
        if (ownedActive.length > 0) {
          await lockVendorRowsSorted(
            tx,
            ownedActive.map((m) => m.vendorId),
          );
          for (const m of ownedActive) {
            const vendor = await tx.vendor.findUniqueOrThrow({
              where: { id: m.vendorId },
              select: { status: true },
            });
            if (vendor.status === 'CANCELLED') continue;
            const others = await tx.vendorUser.count({
              where: {
                vendorId: m.vendorId,
                role: 'OWNER',
                status: 'ACTIVE',
                userId: { not: userId },
                user: { deactivatedAt: null },
              },
            });
            if (others === 0) return 'blocked_last_owner';
          }
        }

        for (const r of reservations) {
          const row = await tx.checkoutReservation.findUnique({
            where: { id: r.id },
            include: { items: true },
          });
          if (!row) continue;
          await releaseReservationItemHolds(tx, row.items);
          await tx.checkoutReservation.delete({ where: { id: r.id } });
        }

        const audited: { type: string; ids: string[] }[] = [
          { type: 'User', ids: [userId] },
          { type: 'CheckoutReservation', ids: reservations.map((r) => r.id) },
        ];

        if (profile) {
          await tx.cartItem.deleteMany({ where: { customerId: profile.id } });

          // addresses
          const addressIds = (
            await tx.address.findMany({
              where: { customerId: profile.id },
              select: { id: true },
            })
          ).map((a) => a.id);
          if (addressIds.length > 0) {
            const used = new Set(
              (
                await tx.branchOrder.findMany({
                  where: { addressId: { in: addressIds } },
                  select: { addressId: true },
                  distinct: ['addressId'],
                })
              ).map((o) => o.addressId!),
            );
            const usedIds = addressIds.filter((id) => used.has(id));
            const unusedIds = addressIds.filter((id) => !used.has(id));
            if (usedIds.length > 0) {
              await tx.address.updateMany({
                where: { id: { in: usedIds } },
                data: {
                  label: null,
                  lat: 0,
                  lng: 0,
                  landmarkNote: null,
                  phoneNumber1: '',
                  phoneNumber2: null,
                  zone: null,
                  isDefault: false,
                  archivedAt: now,
                },
              });
            }
            if (unusedIds.length > 0) {
              await tx.address.deleteMany({
                where: { id: { in: unusedIds } },
              });
            }
            audited.push({ type: 'Address', ids: addressIds });
          }

          // her free text on her orders
          const orders = await tx.branchOrder.findMany({
            where: { customerOrder: { customerId: profile.id } },
            select: { id: true },
          });
          const orderIds = orders.map((o) => o.id);
          if (orderIds.length > 0) {
            await tx.branchOrder.updateMany({
              where: { id: { in: orderIds } },
              data: { customerNote: null },
            });
            await tx.branchOrder.updateMany({
              where: { id: { in: orderIds }, notReceivedReason: { not: null } },
              data: { notReceivedReason: REDACTED_TEXT },
            });
            // a cancellation reason with no structured code is free text
            // (hers when she cancelled; older store text may name her too)
            await tx.branchOrder.updateMany({
              where: {
                id: { in: orderIds },
                cancellationReason: { not: null },
                cancellationReasonCode: null,
              },
              data: { cancellationReason: REDACTED_TEXT },
            });
            await tx.branchOrderItem.updateMany({
              where: {
                branchOrderId: { in: orderIds },
                cancelledReason: { not: null },
              },
              data: { cancelledReason: REDACTED_TEXT },
            });
            await tx.branchOrderReschedule.updateMany({
              where: { branchOrderId: { in: orderIds }, byUserId: userId },
              data: { note: null },
            });
            // the «لم يصلني» reason travels in its outbox event to the store
            await tx.$executeRaw`
              UPDATE outbox_events
              SET payload = payload - 'reason' - 'note' - 'customer_note'
              WHERE payload->>'branch_order_id' = ANY(${orderIds})`;
          }

          // her returns: her note and photo links
          const returns = await tx.return.findMany({
            where: {
              branchOrderItem: {
                branchOrder: { customerOrder: { customerId: profile.id } },
              },
            },
            select: { id: true },
          });
          const returnIds = returns.map((r) => r.id);
          if (returnIds.length > 0) {
            await tx.return.updateMany({
              where: { id: { in: returnIds } },
              data: { reasonNote: null, photoUrls: [] },
            });
            audited.push({ type: 'Return', ids: returnIds });
          }

          // her reviews: the rating stays; text, revisions and photos go
          const reviewIds = (
            await tx.review.findMany({
              where: { customerId: profile.id },
              select: { id: true },
            })
          ).map((r) => r.id);
          if (reviewIds.length > 0) {
            await tx.review.updateMany({
              where: { id: { in: reviewIds } },
              data: { body: REDACTED_TEXT, authorDisplay: 'ANONYMOUS' },
            });
            await tx.reviewRevision.deleteMany({
              where: { reviewId: { in: reviewIds } },
            });
            audited.push({ type: 'Review', ids: reviewIds });
          }
          const media = await tx.reviewMedia.findMany({
            where: { customerId: profile.id },
            select: { id: true, reviewId: true, fileName: true },
          });
          if (media.length > 0) {
            mediaFiles.push(...media);
            await tx.reviewMedia.deleteMany({
              where: { id: { in: media.map((m) => m.id) } },
            });
            audited.push({ type: 'ReviewMedia', ids: media.map((m) => m.id) });
          }
          await tx.reviewReport.updateMany({
            where: { reporterId: profile.id },
            data: { reason: REDACTED_TEXT },
          });
          await tx.customerProfile.update({
            where: { id: profile.id },
            data: { displayName: null },
          });
        }
        // an «OTHER» report must keep a note of 10+ characters (CHECK)
        await tx.contentReport.updateMany({
          where: { reporterId: userId, reason: 'OTHER' },
          data: { note: REDACTED_REPORT_NOTE },
        });
        await tx.contentReport.updateMany({
          where: { reporterId: userId, reason: { not: 'OTHER' } },
          data: { note: null },
        });

        // the audit log: technical entries only
        for (const { type, ids } of audited) {
          if (ids.length === 0) continue;
          await tx.auditLog.updateMany({
            where: { entityType: type, entityId: { in: ids } },
            data: { beforeState: ERASED_STATE, afterState: ERASED_STATE },
          });
        }
        // what she did herself as a shopper (no store actor snapshot)
        await tx.$executeRaw`
          UPDATE audit_logs
          SET "beforeState" = '{"erased": true}'::jsonb, "afterState" = '{"erased": true}'::jsonb
          WHERE "actorId" = ${userId}
            AND NOT (coalesce("afterState", '{}'::jsonb) ? ${ACTOR_SNAPSHOT_KEY})`;
        // her work for a store keeps its record; her name leaves it
        await tx.$executeRaw`
          UPDATE audit_logs
          SET "afterState" = jsonb_set("afterState", ARRAY[${ACTOR_SNAPSHOT_KEY}, 'display_name'], 'null'::jsonb)
          WHERE "actorId" = ${userId}
            AND coalesce("afterState", '{}'::jsonb) ? ${ACTOR_SNAPSHOT_KEY}`;

        // memberships: no longer an active member anywhere. An employee's
        // membership is suspended (as a store would); a co-owner's is
        // removed - the database allows SUSPENDED for employees only, and
        // nothing references a membership row. Checked above: no store is
        // left without an active owner.
        const activeMemberships = memberships.filter(
          (m) => m.status === 'ACTIVE',
        );
        for (const m of activeMemberships) {
          if (m.role === 'BRANCH_EMPLOYEE') {
            await tx.vendorUser.update({
              where: { id: m.id },
              data: { status: 'SUSPENDED' },
            });
          } else {
            await tx.vendorUser.delete({ where: { id: m.id } });
          }
          await tx.auditLog.create({
            data: {
              actorId: null,
              correlationId: 'sweep:account-erasure',
              action:
                m.role === 'BRANCH_EMPLOYEE'
                  ? 'vendor_user.suspended_on_erasure'
                  : 'vendor_user.removed_on_erasure',
              entityType: 'VendorUser',
              entityId: m.id,
              afterState: { role: m.role, vendor_id: m.vendorId },
            },
          });
        }

        await tx.favorite.deleteMany({ where: { userId } });
        await tx.storeFollow.deleteMany({ where: { userId } });
        await tx.contentReaction.deleteMany({ where: { userId } });
        await tx.variantAvailabilitySubscription.deleteMany({
          where: { userId },
        });
        await tx.notificationPreference.deleteMany({ where: { userId } });
        await tx.notification.deleteMany({
          where: { recipientUserId: userId },
        });
        await tx.outboxDeliveryTarget.deleteMany({
          where: { recipientUserId: userId },
        });
        // her email identity ends: her codes (any address she proved or
        // asked for), the finished sign-up codes of her current address,
        // and every email still queued for her or for one of those codes -
        // a relay that already picked one up re-checks before sending
        // (EmailOutboxRelayService.stillSendable)
        const emailCodeIds = (
          await tx.emailCode.findMany({
            where: {
              OR: [
                { userId },
                ...(user.emailNormalized
                  ? [
                      {
                        email: user.emailNormalized,
                        userId: null,
                        consumedAt: { not: null },
                      },
                    ]
                  : []),
              ],
            },
            select: { id: true },
          })
        ).map((c) => c.id);
        await tx.emailOutbox.deleteMany({
          where: {
            OR: [{ userId }, { emailCodeId: { in: emailCodeIds } }],
          },
        });
        await tx.emailCode.deleteMany({ where: { id: { in: emailCodeIds } } });
        // an account created with an email has no phone (and no OTP codes);
        // a null filter would make this call throw and stop the erasure
        if (user.phone !== null) {
          await tx.otpCode.deleteMany({ where: { phone: user.phone } });
        }
        await tx.idempotencyKey.deleteMany({ where: { scope: userId } });

        await tx.user.update({
          where: { id: userId },
          data: {
            phone: erasedPhonePlaceholder(userId),
            passwordHash: '!erased',
            // the address is free again: it can register a new account,
            // and no sign-in, reset or email change finds this one by it
            email: null,
            emailNormalized: null,
            emailVerifiedAt: null,
            phoneVerifiedAt: null,
            sessionVersion: { increment: 1 },
            erasedAt: now,
            erasureEligibleAt: null,
          },
        });
        await tx.auditLog.create({
          data: {
            actorId: null,
            correlationId: 'sweep:account-erasure',
            action: 'user.erased',
            entityType: 'User',
            entityId: userId,
            afterState: ERASED_STATE,
          },
        });
        return 'erased';
      },
    );
    if (outcome === 'erased') {
      // her review photos: only ever streamed by the API (never public
      // files); the rows are gone, the files follow
      for (const m of mediaFiles) {
        await unlink(reviewMediaPath(m.reviewId, m.fileName)).catch(
          () => undefined,
        );
      }
      try {
        await this.sessions.revokeAllForUser(userId);
      } catch (err) {
        // the version bump already refuses every session
        this.logger.warn(
          `erased ${userId}: removing its sessions failed: ${String(err)}`,
        );
      }
    }
    return outcome;
  }
}
