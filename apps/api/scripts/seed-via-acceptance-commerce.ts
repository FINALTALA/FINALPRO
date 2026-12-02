
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as bcrypt from 'bcryptjs';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';

const db = 'via_acceptance_demo_2026';
const marker = 'via-acceptance-v1';
function id(key: string): string {
  const digest = createHash('sha256').update(marker + ':' + key).digest('hex');
  return [digest.slice(0, 8), digest.slice(8, 12), '4' + digest.slice(13, 16), 'a' + digest.slice(17, 20), digest.slice(20, 32)].join('-');
}

async function main() {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (url.origin !== 'null' || url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' || url.port !== '55442' || url.pathname !== '/' + db || url.username !== 'via_demo' || url.search || url.hash ||
      process.env.VIA_DEMO_MARKER !== marker || process.env.REDIS_URL !== 'redis://127.0.0.1:56389/1' ||
      process.env.UPLOADS_DIR !== 'C:\\fpwt\\via-acceptance-demo\\uploads' ||
      process.env.PLATFORM_MEDIA_DIR !== 'C:\\fpwt\\via-acceptance-demo\\platform-media') {
    throw new Error('Refusing to seed an unverified environment.');
  }
  const prisma = new PrismaClient({ adapter: new PrismaPg(url.toString()) });
  try {
    const [identity] = await prisma.$queryRaw<{ name: string; marker: string }[]> `SELECT current_database() AS name, shobj_description(oid, 'pg_database') AS marker FROM pg_database WHERE datname = current_database()`;
    if (identity?.name !== db || identity.marker !== marker) throw new Error('DEMO database marker mismatch.');
    const roster = resolve('docs', 'acceptance-accounts.private.json');
    const roles = ['Customer', 'Store owner', 'Branch employee', 'Verification reviewer'] as const;
    const generated = [24, 10, 14, 1].flatMap((count, role) => Array.from({length: count}, (_, i) => {
      const suffix = String(role * 100 + i + 1000);
      return { role: roles[role], index: i, phone: '+97056000' + suffix, email: 'via-' + suffix + '@example.invalid' };
    }));
    const password = existsSync(roster)
      ? (JSON.parse(readFileSync(roster, 'utf8')) as { password: string }).password
      : randomBytes(18).toString('base64url') + 'A1!';
    if (!existsSync(roster)) writeFileSync(roster, JSON.stringify({ password, accounts: generated }, null, 2), { flag: 'wx' });
    const passwordHash = await bcrypt.hash(password, 10);
    const anchor = new Date();
    const hoursBefore = (hours: number) => new Date(anchor.getTime() - hours * 3600000);

    await prisma.$transaction(async (tx) => {
      const stores = await tx.vendor.findMany({ orderBy: { slug: 'asc' }, include: { storeBranches: { orderBy: { id: 'asc' } } } });


      const cities = [
        ['Nablus', '\u0646\u0627\u0628\u0644\u0633', 32.221, 35.254],
        ['Ramallah', '\u0631\u0627\u0645 \u0627\u0644\u0644\u0647', 31.903, 35.202],
        ['Hebron', '\u0627\u0644\u062e\u0644\u064a\u0644', 31.532, 35.099],
        ['Jenin', '\u062c\u0646\u064a\u0646', 32.461, 35.300],
        ['Tulkarm', '\u0637\u0648\u0644\u0643\u0631\u0645', 32.312, 35.028],
        ['Bethlehem', '\u0628\u064a\u062a \u0644\u062d\u0645', 31.705, 35.202],
        ['Qalqilya', '\u0642\u0644\u0642\u064a\u0644\u064a\u0629', 32.189, 34.971],
        ['Salfit', '\u0633\u0644\u0641\u064a\u062a', 32.085, 35.185],
      ] as const;
      const cityBranches = stores.filter((store) => store.slug.startsWith('qa-'))
        .flatMap((store) => store.storeBranches.filter((branch) => !branch.archivedAt));
      for (const [index, [en, ar, lat, lng]] of cities.entries()) {
        const branch = cityBranches[index];
        if (!branch) throw new Error('Not enough isolated scenario branches for the city fixtures.');
        if (!branch.name.startsWith('DEMO ')) {
          await tx.storeBranch.update({
            where: { id: branch.id },
            data: { name: ['DEMO', en, ar].join(' '), lat, lng },
          });
        }
      }

      const customers: string[] = [];
      for (const entry of generated) {
        const user = await tx.user.upsert({
          where: { id: id('user:' + entry.phone) },
          create: { id: id('user:' + entry.phone), phone: entry.phone, email: entry.email, passwordHash, phoneVerifiedAt: anchor,
            platformRole: entry.role === 'Verification reviewer' ? 'VERIFICATION_REVIEWER' : null },
          update: {},
        });
        if (entry.role === 'Customer') {
          const profile = await tx.customerProfile.upsert({ where: { userId: user.id },
            create: { id: id('profile:' + entry.phone), userId: user.id, displayName: 'DEMO Customer ' + (entry.index + 1) }, update: {} });
          customers.push(profile.id);
        }
        if (entry.role === 'Store owner' || entry.role === 'Branch employee') {
          const vendor = stores[entry.index % stores.length];
          const branch = vendor.storeBranches.find((candidate) => candidate.archivedAt === null);
          if (entry.role === 'Branch employee' && !branch) continue;
          const owner = entry.role === 'Store owner';
          await tx.vendorUser.upsert({ where: { id: id('membership:' + entry.phone) },
            create: { id: id('membership:' + entry.phone), userId: user.id, vendorId: vendor.id,
              role: owner ? 'OWNER' : 'BRANCH_EMPLOYEE', branchId: owner ? null : branch?.id }, update: {} });

        }
      }

      const pool = await tx.branchStock.findMany({
        where: { quantity: { gte: 12 }, reservedQuantity: 0,
          vendor: { status: 'ACTIVE', subscriptionStatus: 'ACTIVE', storefrontPublished: true },
          branch: { archivedAt: null, verificationStatus: 'APPROVED' },
          offerVariant: { matchProposalStatus: 'CONFIRMED', vendorOffer: { status: 'ACTIVE', archivedAt: null, canonicalProductId: { not: null } } } },
        include: { offerVariant: { include: { vendorOffer: true } } },
        orderBy: { id: 'asc' },
      });
      const eligibleVendors = [...new Set(pool.map((stock) => stock.vendorId))];
      if (eligibleVendors.length < 2) throw new Error('Need stock in two eligible stores.');
      const owners = await tx.vendorUser.findMany({ where: { role: 'OWNER', vendorId: { in: eligibleVendors } }, orderBy: { id: 'asc' } });

      for (let i = 0; i < 60; i++) {
        const customerId = customers[i % customers.length];
        const orderId = id('checkout:' + i);
        if (await tx.customerOrder.findUnique({ where: { id: orderId }, select: { id: true } })) continue;
        const createdAt = hoursBefore(48 + i);
        await tx.customerOrder.create({ data: { id: orderId, customerId, createdAt } });
        const storesForOrder = i % 6 === 0 ? eligibleVendors.slice(0, 2) : [eligibleVendors[i % eligibleVendors.length]];
        for (const [j, vendorId] of storesForOrder.entries()) {
          const candidates = pool.filter((stock) => stock.vendorId === vendorId);
          const stock = candidates[i % candidates.length];
          const owner = owners.find((candidate) => candidate.vendorId === vendorId);
          if (!owner) throw new Error('Order requires an owner.');
          const variant = stock.offerVariant;
          const offer = variant.vendorOffer;
          const amount = variant.basePrice;
          const status = i < 24 ? 'COMPLETED' : i % 4 === 0 ? 'PREPARING' : i % 4 === 1 ? 'PICKED_UP' : i % 4 === 2 ? 'CANCELLED' : 'PLACED';
          const sold = status === 'PICKED_UP' || status === 'COMPLETED';
          const branchOrderId = id('branch-order:' + i + ':' + j);
          const itemId = id('item:' + i + ':' + j);
          const completedAt = status === 'COMPLETED' ? hoursBefore(18 + i / 2) : null;
          const fee = i % 2 === 0 ? 0 : 5;
          await tx.branchOrder.create({ data: { id: branchOrderId, customerOrderId: orderId, vendorId, branchId: stock.branchId,
            fulfilmentMethod: 'PICKUP', paymentMethod: 'COD', status, subtotal: amount, total: amount,
            pickupCode: String(920000 + i * 2 + j), createdAt, pickedUpAt: sold ? hoursBefore(32 + i / 3) : null, completedAt,
            codCollectedAmount: sold ? amount : null, codCollectedAt: sold ? hoursBefore(32 + i / 3) : null,
            returnPolicySnapshotEnabled: true, returnPolicySnapshotMode: 'REFUND_ONLY', returnPolicySnapshotWindowDays: 14, returnPolicySnapshotFeeIls: fee,
            preparationStartedAt: status === 'PREPARING' ? hoursBefore(12) : null,
            preparationStartedById: status === 'PREPARING' ? owner.userId : null,
            preparationStartedByRole: status === 'PREPARING' ? 'OWNER' : null,
            cancellationReason: status === 'CANCELLED' ? 'DEMO customer cancellation' : null } });
          // A whole-order cancellation cancels every active line (schema: BranchOrderItem.cancelledAt).
          await tx.branchOrderItem.create({ data: { id: itemId, vendorId, branchOrderId, offerVariantId: variant.id, quantity: 1, unitPrice: amount,
            titleArSnapshot: offer.titleAr, titleEnSnapshot: offer.titleEn, createdAt,
            cancelledAt: status === 'CANCELLED' ? new Date(createdAt.getTime() + 3600000) : null,
            cancelledReason: status === 'CANCELLED' ? 'DEMO customer cancellation' : null } });
          if (status !== 'CANCELLED') {
            const updated = await tx.branchStock.update({ where: { id: stock.id }, data: { quantity: { decrement: 1 } } });
            await tx.stockMovement.create({ data: { id: id('order-stock:' + i + ':' + j), vendorId, branchId: stock.branchId,
              offerVariantId: variant.id, quantityDelta: -1, resultingQuantity: updated.quantity, reason: 'ORDER_SALE', reasonNote: 'DEMO order',
              branchOrderId, createdAt } });
          }
          if (completedAt && i < 12 && j === 0) {
            const returnStatus = i < 6 ? 'REFUNDED' : i < 8 ? 'REQUESTED' : i < 10 ? 'APPROVED_AWAITING_DROPOFF' : 'REJECTED';
            const returnId = id('return:' + i);
            await tx.return.create({ data: { id: returnId, vendorId, branchOrderItemId: itemId, reason: 'WRONG_ITEM', status: returnStatus,
              vendorReviewDueAt: new Date(anchor.getTime() + 2 * 86400000), createdAt: hoursBefore(12),
              rejectedAt: returnStatus === 'REJECTED' ? hoursBefore(8) : null,
              disputeDeadlineAt: returnStatus === 'REJECTED' ? new Date(anchor.getTime() + 2 * 86400000) : null,
              rejectionReason: returnStatus === 'REJECTED' ? 'DEMO rejection scenario' : null,
              code: returnStatus === 'APPROVED_AWAITING_DROPOFF' ? String(930000 + i) : null,
              codeExpiresAt: returnStatus === 'APPROVED_AWAITING_DROPOFF' ? new Date(anchor.getTime() + 2 * 86400000) : null,
              receivedAt: returnStatus === 'REFUNDED' ? hoursBefore(6) : null,
              receivedByUserId: returnStatus === 'REFUNDED' ? owner.userId : null,
              receivingBranchId: returnStatus === 'REFUNDED' ? stock.branchId : null } });
            if (returnStatus === 'REFUNDED') {
              await tx.branchOrderRefund.create({ data: { id: id('refund:' + i), branchOrderId, branchOrderItemId: itemId, returnId,
                reason: 'ITEM_RETURNED', initiatedBy: 'STAFF', method: 'COD_CASH', approvedByUserId: owner.userId,
                amount: Math.max(0, Number(amount) - fee), createdAt: hoursBefore(5) } });
            }
          }
          if (completedAt && i >= 12 && j === 0) {
            const reviewId = id('review:' + i);
            await tx.review.create({ data: { id: reviewId, customerId, sourceBranchOrderItemId: itemId, targetType: 'PRODUCT',
              canonicalProductId: offer.canonicalProductId, rating: i % 5 + 1,
              body: i % 2 === 0 ? 'DEMO: The fit matched the size guide.' : 'DEMO: The garment felt smaller than expected.',
              purchasedTitle: offer.titleEn, createdAt: hoursBefore(4) } });
            if (i % 3 === 0) await tx.reviewReport.create({ data: { id: id('review-report:' + i), reviewId,
              reporterId: customers[(i + 1) % customers.length], reason: 'DEMO moderation queue fixture', createdAt: hoursBefore(3) } });
          }
        }
      }
      for (let i = 0; i < 8; i++) {
        const saleId = id('pos:' + i);
        if (await tx.storeSale.findUnique({ where: { id: saleId }, select: { id: true } })) continue;
        const vendorId = eligibleVendors[i % eligibleVendors.length];
        const stock = pool.filter((candidate) => candidate.vendorId === vendorId)[i];
        const owner = owners.find((candidate) => candidate.vendorId === vendorId);
        if (!owner) throw new Error('POS fixture requires an owner.');
        const offer = stock.offerVariant.vendorOffer;
        const unitPrice = stock.offerVariant.basePrice;
        const updated = await tx.branchStock.update({ where: { id: stock.id }, data: { quantity: { decrement: 1 } } });
        const movement = await tx.stockMovement.create({ data: { id: id('pos-stock:' + i), vendorId, branchId: stock.branchId, offerVariantId: stock.offerVariantId,
          quantityDelta: -1, resultingQuantity: updated.quantity, reason: 'SALE', reasonNote: 'DEMO cash sale', actorId: owner.userId, actorRole: 'OWNER' } });
        await tx.storeSale.create({ data: { id: saleId, vendorId, branchId: stock.branchId, saleNumber: 1000 + i,
          paymentMethod: 'CASH', total: unitPrice, soldById: owner.userId } });
        await tx.storeSaleItem.create({ data: { id: id('pos-item:' + i), vendorId, storeSaleId: saleId, vendorOfferId: offer.id,
          offerVariantId: stock.offerVariantId, quantity: 1, unitPrice, lineTotal: unitPrice, titleArSnapshot: offer.titleAr,
          titleEnSnapshot: offer.titleEn, saleMovementId: movement.id } });
      }
    }, { timeout: 90_000 });

    // Lifecycle consistency for every DEMO branch order, whichever earlier
    // stage wrote it (seed-scenarios.ts writes final statuses directly).
    // Idempotent: each statement only touches rows that still break a rule.
    //  - COMPLETED always passes BranchOrderService.transition, which sets
    //    completedAt (a pickup is picked up before it completes).
    //  - CANCELLED cancels every active line (BranchOrderItem.cancelledAt),
    //    one hour after the order was placed, never in the future.
    const repaired = await prisma.$transaction(async (tx) => {
      const pickedUp = await tx.$executeRaw`
        UPDATE branch_orders
           SET "pickedUpAt" = "updatedAt"
         WHERE status = 'COMPLETED' AND "fulfilmentMethod" = 'PICKUP' AND "pickedUpAt" IS NULL`;
      // GREATEST skips NULLs; updatedAt is never before createdAt, so the
      // completion is never before the order was placed or handed over.
      const completed = await tx.$executeRaw`
        UPDATE branch_orders
           SET "completedAt" = GREATEST("deliveredAt", "pickedUpAt", "updatedAt")
         WHERE status = 'COMPLETED' AND ("completedAt" IS NULL OR "completedAt" < "createdAt")`;
      const cancelledLines = await tx.$executeRaw`
        UPDATE branch_order_items i
           SET "cancelledAt" = LEAST(o."createdAt" + interval '1 hour', now()),
               "cancelledReason" = COALESCE(o."cancellationReason", 'DEMO cancellation')
          FROM branch_orders o
         WHERE i."branchOrderId" = o.id AND o.status = 'CANCELLED' AND i."cancelledAt" IS NULL`;
      return { pickedUp, completed, cancelledLines };
    });
    console.log('DEMO lifecycle consistency', JSON.stringify(repaired));
    console.log('DEMO commerce fixtures ready');
  } finally {
    await prisma.$disconnect();
  }
}
main().catch((error: unknown) => {
  console.error('DEMO commerce fixture failed.', error instanceof Error ? error.name : '');
  process.exitCode = 1;
});

