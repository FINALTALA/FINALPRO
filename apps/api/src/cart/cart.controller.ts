import {
  Body,
  ConflictException,
  Controller,
  HttpException,
  Delete,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Post,
  Put,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { Request } from 'express';
import { CurrentUser } from '../auth/current-user.decorator';
import {
  AuthenticatedUser,
  SessionAuthGuard,
} from '../auth/session-auth.guard';
import { IdempotencyCompletionService } from '../common/idempotency/idempotency-completion.service';
import { IdempotencyInterceptor } from '../common/idempotency/idempotency.interceptor';
import { bucketForStock } from '../common/availability.util';
import {
  loadOpeningStates,
  type OpeningState,
} from '../common/branch-opening.util';
import { FulfilmentEligibilityService } from '../fulfilment/fulfilment-eligibility.service';
import { PrismaService } from '../prisma/prisma.service';
import { assertItemsPurchasable } from '../checkout/purchase-eligibility.util';
import { heldOfferIds, OPEN_HOLD_SELECT } from '../offers/platform-hold.util';
import { SubscriptionGateService } from '../subscriptions/subscription-gate.service';
import { AddCartItemDto } from './dto/add-cart-item.dto';
import { UpdateCartItemDto } from './dto/update-cart-item.dto';
import { MergeGuestCartDto } from './dto/merge-guest-cart.dto';
import {
  CART_LINE_LIMIT,
  assertWithinCartLineLimit,
  lockCartVariant,
} from './cart-line-limit';
import {
  PriceConfig,
  computeEffectivePrice,
} from '../offers/pricing/effective-price.util';

function cartItemDto(item: {
  id: string;
  vendorId: string;
  offerVariantId: string;
  quantity: number;
  offerVariant: PriceConfig & {
    sellerSku: string;
    colorCode?: string | null;
    sizeCode?: string | null;
    size?: string | null;
    offerColor?: {
      nameAr: string;
      nameEn: string | null;
      hex: string | null;
      swatchUrl: string | null;
    } | null;
    vendorOffer: { titleAr: string; titleEn: string };
  };
}) {
  return {
    id: item.id,
    vendor_id: item.vendorId,
    offer_variant_id: item.offerVariantId,
    quantity: item.quantity,
    title_ar: item.offerVariant.vendorOffer.titleAr,
    title_en: item.offerVariant.vendorOffer.titleEn,
    // Product colours: the line's colour (name + swatch) and size.
    color_code: item.offerVariant.colorCode ?? null,
    color_name_ar: item.offerVariant.offerColor?.nameAr ?? null,
    color_name_en: item.offerVariant.offerColor?.nameEn ?? null,
    color_hex: item.offerVariant.offerColor?.hex ?? null,
    color_swatch_url: item.offerVariant.offerColor?.swatchUrl ?? null,
    size_code: item.offerVariant.sizeCode ?? null,
    size_label: item.offerVariant.size ?? null,
    // Sprint 17 (blocker 1): the one shared, read-only price
    // computation - see offers/pricing/effective-price.util.ts.
    unit_price: computeEffectivePrice(item.offerVariant),
  };
}

// Sprint 10 (PDR-002/003): a signed-in customer's server-side cart.
// Deliberately no fulfilment/branch concept here at all - that's
// chosen at checkout (RB-ORD-002), not add-to-cart. PDR-002 restricts
// cart entirely to signed-in customers - SessionAuthGuard is the whole
// boundary. «سلة الزائرة» (2026-12-04): a visitor's cart lives ONLY in her
// browser (never stored here, no public endpoint); once she signs in it is
// offered to POST /cart/merge-guest below, which rebuilds every line here.
@Controller('cart')
@UseGuards(SessionAuthGuard)
export class CartController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly subscriptionGate: SubscriptionGateService,
    private readonly idempotencyCompletion: IdempotencyCompletionService,
    private readonly fulfilment: FulfilmentEligibilityService,
  ) {}

  // A platform staff account made out of band (seed-platform-staff.ts)
  // has no CustomerProfile. It is never given one here: reading its
  // cart answers empty (see list()), and changing it is refused with a
  // typed 403 rather than a 500.
  private async findCustomerId(
    user: AuthenticatedUser,
  ): Promise<string | null> {
    const profile = await this.prisma.customerProfile.findUnique({
      where: { userId: user.id },
      select: { id: true },
    });
    return profile?.id ?? null;
  }

  private async requireCustomerId(user: AuthenticatedUser): Promise<string> {
    const customerId = await this.findCustomerId(user);
    if (!customerId) {
      throw new ForbiddenException({
        code: 'CUSTOMER_PROFILE_REQUIRED',
        message: 'This account has no customer profile, so it has no cart',
      });
    }
    return customerId;
  }

  /**
   * «دقة صفحة المنتج قبل السلة» + «سلامة السلة والحجز واختيار الفرع»: refuses
   * a line quantity - an add, or a change of a cart line - whose version is
   * sold out now (409 VARIANT_SOLD_OUT) or that no single sellable branch can
   * fill (409 QUANTITY_NOT_AVAILABLE). The details carry only what is
   * already in the cart - never a branch's stock or a number derived from
   * it. Read-only: nothing is held for a cart line (reserve holds).
   */
  private async assertAddable(
    vendorId: string,
    offerVariantId: string,
    lineQuantity: number,
    inCart: number,
  ): Promise<void> {
    const facts = (
      await this.fulfilment.availableByVariant([
        { id: offerVariantId, vendorId },
      ])
    ).get(offerVariantId);
    const oneBranch = facts?.purchasable ? facts.maxSingleBranch : 0;
    if (oneBranch <= 0) {
      throw new ConflictException({
        code: 'VARIANT_SOLD_OUT',
        message: 'This version is sold out',
      });
    }
    if (lineQuantity > oneBranch) {
      throw new ConflictException({
        code: 'QUANTITY_NOT_AVAILABLE',
        message:
          'This quantity is not available right now - choose a smaller quantity',
        details: [{ in_cart: inCart }],
      });
    }
  }

  private itemInclude() {
    return {
      offerVariant: {
        select: {
          basePrice: true,
          salePrice: true,
          discountPercent: true,
          discountStartAt: true,
          discountEndAt: true,
          sellerSku: true,
          colorCode: true,
          sizeCode: true,
          size: true,
          offerColor: {
            select: { nameAr: true, nameEn: true, hex: true, swatchUrl: true },
          },
          vendorOffer: { select: { titleAr: true, titleEn: true } },
        },
      },
    } as const;
  }

  // Sprint 14 (PDR-017, approved baseline 3.4): the cart is the one
  // surface that may show a quantity limit - each line reports its
  // availability bucket, whether the offer/store is still purchasable,
  // the public per-line `purchase_limit`, and `quantity_available` -
  // whether ONE sellable branch can prepare the saved quantity right now
  // (checkout never splits a store). A yes/no, never a figure: the cart
  // reveals no branch stock. The real stock/eligibility enforcement stays
  // in quote/reserve/confirm.
  @Get()
  async list(@CurrentUser() user: AuthenticatedUser) {
    // AppShell reads this on every page for the cart badge. Without a
    // CustomerProfile there can be no cart rows (CartItem.customerId
    // references the profile), so the cart is empty.
    const customerId = await this.findCustomerId(user);
    if (!customerId) return [];
    const items = await this.prisma.cartItem.findMany({
      where: { customerId },
      orderBy: { createdAt: 'desc' },
      include: {
        offerVariant: {
          select: {
            basePrice: true,
            salePrice: true,
            discountPercent: true,
            discountStartAt: true,
            discountEndAt: true,
            sellerSku: true,
            colorCode: true,
            sizeCode: true,
            size: true,
            offerColor: {
              select: {
                nameAr: true,
                nameEn: true,
                hex: true,
                swatchUrl: true,
              },
            },
            vendorOffer: {
              select: {
                titleAr: true,
                titleEn: true,
                status: true,
                platformHolds: OPEN_HOLD_SELECT,
              },
            },
            vendor: { select: { storefrontPublished: true, status: true } },
            branchStocks: { select: { branchId: true, quantity: true } },
          },
        },
      },
    });
    // PD-2: the shared read side - sellable branches only, the most ONE
    // branch can supply (checkout never splits a line), and a vendor
    // that can't sell right now (incl. its subscription) gives 0.
    const available = await this.fulfilment.availableByVariant(
      items.map((i) => ({ id: i.offerVariantId, vendorId: i.vendorId })),
    );
    const pickupOpening = await this.pickupOpenings(items);
    return items.map((item) => {
      // VIA phase 2C: a line whose offer is under a platform hold stays in
      // the cart (removable) but is not purchasable; `unavailable_reason`
      // tells the page why.
      const held = item.offerVariant.vendorOffer.platformHolds.length > 0;
      const purchasable =
        !held &&
        item.offerVariant.vendorOffer.status === 'ACTIVE' &&
        (available.get(item.offerVariantId)?.purchasable ?? false);
      const stock = purchasable
        ? (available.get(item.offerVariantId)?.maxSingleBranch ?? 0)
        : 0;
      return {
        ...cartItemDto(item),
        availability: bucketForStock(stock),
        purchase_limit: CART_LINE_LIMIT,
        // «سلامة السلة»: whether ONE branch can fill this line's quantity now
        // - a yes / no, never the stock behind it
        quantity_available: purchasable && stock > 0 && item.quantity <= stock,
        purchasable,
        unavailable_reason: held ? 'PLATFORM_HOLD' : null,
        pickup_opening: purchasable
          ? (pickupOpening.get(item.id) ?? null)
          : null,
      };
    });
  }

  /**
   * «ساعات العمل والإغلاقات v1» («أقرب فتح» in the cart): per line, among the
   * physical sellable branches holding enough stock for it, "open now" (the
   * first open one) or else the earliest next opening. Informational only -
   * hours never block buying or pickup. Absent = no such branch has hours.
   */
  private async pickupOpenings(
    items: {
      id: string;
      quantity: number;
      offerVariant: { branchStocks: { branchId: string; quantity: number }[] };
    }[],
  ): Promise<Map<string, OpeningState>> {
    const result = new Map<string, OpeningState>();
    const candidate = (i: (typeof items)[number]) =>
      i.offerVariant.branchStocks
        .filter((st) => st.quantity >= i.quantity)
        .map((st) => st.branchId);
    const ids = [...new Set(items.flatMap(candidate))];
    if (ids.length === 0) return result;
    const branches = await this.prisma.storeBranch.findMany({
      where: {
        id: { in: ids },
        isPhysical: true,
        archivedAt: null,
        verificationStatus: 'APPROVED',
      },
      select: { id: true },
    });
    const states = await loadOpeningStates(
      this.prisma,
      branches.map((b) => b.id),
    );
    for (const item of items) {
      const known = candidate(item)
        .map((id) => states.get(id))
        .filter(
          (st): st is NonNullable<typeof st> => !!st && st.open_now !== null,
        );
      if (known.length === 0) continue;
      const open = known.find((st) => st.open_now);
      if (open) {
        result.set(item.id, {
          open_now: true,
          open_until: open.open_until,
          next_open_at: open.next_open_at,
        });
        continue;
      }
      const next = known
        .map((st) => st.next_open_at)
        .filter((x): x is string => !!x)
        .sort()[0];
      result.set(item.id, {
        open_now: false,
        open_until: null,
        next_open_at: next ?? null,
      });
    }
    return result;
  }

  // Adding an already-present (customer, vendor, variant) line
  // increments its quantity rather than creating a duplicate row - the
  // model's own @@unique enforces this is the only possible outcome.
  // Codex review round 2 on commit d0ea80d:
  //  - eligibility (offer/vendor/subscription state) is now checked
  //    here too, not just at checkout - reusing the exact same
  //    predicate quote/reserve/confirm use (assertItemsPurchasable).
  //  - IdempotencyInterceptor + recording completion inside the same
  //    transaction, so a network retry can never double the quantity -
  //    the exact bug flagged in review (a plain upsert's own
  //    `increment` is NOT naturally idempotent on retry).
  @Post('items')
  @UseInterceptors(IdempotencyInterceptor)
  async addItem(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: AddCartItemDto,
    @Req() req: Request,
  ) {
    const customerId = await this.requireCustomerId(user);
    const variant = await this.prisma.offerVariant.findUnique({
      where: { id: dto.offer_variant_id },
    });
    if (!variant || variant.vendorId !== dto.vendor_id) {
      throw new NotFoundException({
        code: 'OFFER_VARIANT_NOT_FOUND',
        message: 'Offer variant not found for this vendor',
      });
    }

    const responseBody = await this.prisma.$transaction(async (tx) => {
      await assertItemsPurchasable(
        tx,
        this.subscriptionGate,
        req.correlationId,
        [{ vendorId: dto.vendor_id, offerVariantId: dto.offer_variant_id }],
      );
      // TB-1: the variant's whole cart total stays within the limit, even
      // under concurrent adds/updates (serialised per customer+variant).
      await lockCartVariant(tx, customerId, dto.offer_variant_id);
      const existing = await tx.cartItem.findUnique({
        where: {
          customerId_vendorId_offerVariantId: {
            customerId,
            vendorId: dto.vendor_id,
            offerVariantId: dto.offer_variant_id,
          },
        },
        select: { id: true, quantity: true },
      });
      await assertWithinCartLineLimit(
        tx,
        customerId,
        dto.offer_variant_id,
        (existing?.quantity ?? 0) + dto.quantity,
        existing?.id ?? null,
      );
      // «دقة صفحة المنتج قبل السلة»: an extra check at add time (NOT a
      // replacement for reserve / confirm, which still re-check and lock):
      // the chosen version must be in stock now, in the quantity the line
      // would then hold, in ONE sellable branch (checkout never splits a
      // line) - the same live figure (holds subtracted) the cart reads.
      // The answer never reveals stock above the public line limit.
      await this.assertAddable(
        dto.vendor_id,
        dto.offer_variant_id,
        (existing?.quantity ?? 0) + dto.quantity,
        existing?.quantity ?? 0,
      );
      const item = await tx.cartItem.upsert({
        where: {
          customerId_vendorId_offerVariantId: {
            customerId,
            vendorId: dto.vendor_id,
            offerVariantId: dto.offer_variant_id,
          },
        },
        create: {
          customerId,
          vendorId: dto.vendor_id,
          offerVariantId: dto.offer_variant_id,
          quantity: dto.quantity,
        },
        update: { quantity: { increment: dto.quantity } },
        include: this.itemInclude(),
      });
      const body = cartItemDto(item);
      await this.idempotencyCompletion.complete(
        tx,
        req.idempotencyClaimId,
        body,
        201,
      );
      return body;
    });
    return responseBody;
  }

  /**
   * «سلة الزائرة والدمج الآمن» (2026-12-04): the signed-in shopper's own
   * visitor cart (kept in her browser until now) joins her cart here. Only
   * the version id and the quantity come from the browser - the store, the
   * product, the price and the availability are all read here, with the
   * SAME rules as adding to the cart (the version and its product exist and
   * are on sale, the store is published and its subscription active, the
   * line limit of 10 for the version across her cart, one sellable branch
   * able to supply the whole line).
   *
   * A line that does not pass is NOT added and NOT changed (never lowered to
   * what would fit): it is reported back with its reason, so the page keeps
   * it for her to see. The others are added (an existing line of the same
   * version grows). Nothing is held - this is a cart, not a reservation.
   * One transaction, one SAVEPOINT per line (a refused line rolls back only
   * itself), the idempotent answer recorded with it: a retried request
   * never adds twice. A workspace request is refused SHOPPING_REQUIRED by
   * SessionAuthGuard like every cart route. The answer carries ids,
   * quantities she sent and reason codes - never a stock figure.
   */
  @Post('merge-guest')
  @UseInterceptors(IdempotencyInterceptor)
  async mergeGuest(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: MergeGuestCartDto,
    @Req() req: Request,
  ) {
    const customerId = await this.requireCustomerId(user);
    // the same version twice in one request is one line (her two adds)
    const wanted = new Map<string, number>();
    for (const line of dto.items) {
      wanted.set(
        line.offer_variant_id,
        (wanted.get(line.offer_variant_id) ?? 0) + line.quantity,
      );
    }
    const variants = await this.prisma.offerVariant.findMany({
      where: { id: { in: [...wanted.keys()] } },
      select: { id: true, vendorId: true },
    });
    const vendorOf = new Map(variants.map((v) => [v.id, v.vendorId]));
    // a fixed order (store, then version) for the locks taken below
    const order = [...wanted.keys()].sort((a, b) => {
      const va = vendorOf.get(a) ?? '';
      const vb = vendorOf.get(b) ?? '';
      return va < vb ? -1 : va > vb ? 1 : a < b ? -1 : a > b ? 1 : 0;
    });

    type NotAddedReason =
      | 'NOT_AVAILABLE'
      | 'SOLD_OUT'
      | 'QUANTITY_NOT_AVAILABLE'
      | 'LINE_LIMIT_EXCEEDED';
    const merged: {
      offer_variant_id: string;
      quantity: number;
      cart_item_id: string;
    }[] = [];
    const notAdded: {
      offer_variant_id: string;
      quantity: number;
      reason: NotAddedReason;
    }[] = [];

    return this.prisma.$transaction(async (tx) => {
      for (const variantId of order) {
        const quantity = wanted.get(variantId)!;
        const vendorId = vendorOf.get(variantId);
        if (!vendorId) {
          notAdded.push({
            offer_variant_id: variantId,
            quantity,
            reason: 'NOT_AVAILABLE',
          });
          continue;
        }
        await tx.$executeRaw`SAVEPOINT guest_line`;
        try {
          await assertItemsPurchasable(
            tx,
            this.subscriptionGate,
            req.correlationId,
            [{ vendorId, offerVariantId: variantId }],
          );
          await lockCartVariant(tx, customerId, variantId);
          const existing = await tx.cartItem.findUnique({
            where: {
              customerId_vendorId_offerVariantId: {
                customerId,
                vendorId,
                offerVariantId: variantId,
              },
            },
            select: { id: true, quantity: true },
          });
          const lineQuantity = (existing?.quantity ?? 0) + quantity;
          await assertWithinCartLineLimit(
            tx,
            customerId,
            variantId,
            lineQuantity,
            existing?.id ?? null,
          );
          await this.assertAddable(
            vendorId,
            variantId,
            lineQuantity,
            existing?.quantity ?? 0,
          );
          const item = await tx.cartItem.upsert({
            where: {
              customerId_vendorId_offerVariantId: {
                customerId,
                vendorId,
                offerVariantId: variantId,
              },
            },
            create: {
              customerId,
              vendorId,
              offerVariantId: variantId,
              quantity,
            },
            update: { quantity: { increment: quantity } },
            select: { id: true },
          });
          await tx.$executeRaw`RELEASE SAVEPOINT guest_line`;
          merged.push({
            offer_variant_id: variantId,
            quantity,
            cart_item_id: item.id,
          });
        } catch (err) {
          await tx.$executeRaw`ROLLBACK TO SAVEPOINT guest_line`;
          await tx.$executeRaw`RELEASE SAVEPOINT guest_line`;
          const reason = guestLineRefusal(err);
          if (!reason) throw err;
          notAdded.push({ offer_variant_id: variantId, quantity, reason });
        }
      }
      const body = { merged, not_added: notAdded };
      await this.idempotencyCompletion.complete(
        tx,
        req.idempotencyClaimId,
        body,
        201,
      );
      return body;
    });
  }

  @Put('items/:id')
  async updateItem(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: UpdateCartItemDto,
  ) {
    const customerId = await this.requireCustomerId(user);
    const existing = await this.prisma.cartItem.findUnique({ where: { id } });
    if (!existing || existing.customerId !== customerId) {
      throw new NotFoundException({
        code: 'CART_ITEM_NOT_FOUND',
        message: 'Cart item not found',
      });
    }
    const item = await this.prisma.$transaction(async (tx) => {
      // TB-1: same per-variant limit as add, under the same lock.
      await lockCartVariant(tx, customerId, existing.offerVariantId);
      // VIA phase 2C: a held offer's line may shrink or be removed, never
      // grow.
      if (dto.quantity > existing.quantity) {
        const variant = await tx.offerVariant.findUniqueOrThrow({
          where: { id: existing.offerVariantId },
          select: { vendorOfferId: true },
        });
        if ((await heldOfferIds(tx, [variant.vendorOfferId])).size > 0) {
          throw new ConflictException({
            code: 'ITEM_NOT_PURCHASABLE',
            message: 'This item is no longer available for purchase',
            details: [
              {
                offer_variant_id: existing.offerVariantId,
                reason: 'PLATFORM_HOLD',
              },
            ],
          });
        }
      }
      await assertWithinCartLineLimit(
        tx,
        customerId,
        existing.offerVariantId,
        dto.quantity,
        id,
      );
      // «سلامة السلة والحجز واختيار الفرع»: the real availability, not only
      // the 10 limit - a quantity that cannot be bought is never saved (the
      // line keeps its saved quantity; the refusal names only that)
      const saved = await tx.cartItem.findUniqueOrThrow({
        where: { id },
        select: { quantity: true },
      });
      await this.assertAddable(
        existing.vendorId,
        existing.offerVariantId,
        dto.quantity,
        saved.quantity,
      );
      return tx.cartItem.update({
        where: { id },
        data: { quantity: dto.quantity },
        include: this.itemInclude(),
      });
    });
    return cartItemDto(item);
  }

  @Delete('items/:id')
  async removeItem(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
  ) {
    const customerId = await this.requireCustomerId(user);
    const existing = await this.prisma.cartItem.findUnique({ where: { id } });
    if (!existing || existing.customerId !== customerId) {
      throw new NotFoundException({
        code: 'CART_ITEM_NOT_FOUND',
        message: 'Cart item not found',
      });
    }
    await this.prisma.cartItem.delete({ where: { id } });
    return { deleted: true };
  }
}

/** «سلة الزائرة»: why one visitor-cart line was not added (a code only - the
 * refusal's own details, e.g. a branch figure, never reach the answer). */
function guestLineRefusal(
  err: unknown,
):
  | 'NOT_AVAILABLE'
  | 'SOLD_OUT'
  | 'QUANTITY_NOT_AVAILABLE'
  | 'LINE_LIMIT_EXCEEDED'
  | null {
  if (!(err instanceof HttpException)) return null;
  const body = err.getResponse() as { code?: unknown } | string;
  const code = typeof body === 'object' ? body.code : undefined;
  switch (code) {
    case 'CART_LINE_LIMIT_EXCEEDED':
      return 'LINE_LIMIT_EXCEEDED';
    case 'VARIANT_SOLD_OUT':
      return 'SOLD_OUT';
    case 'QUANTITY_NOT_AVAILABLE':
      return 'QUANTITY_NOT_AVAILABLE';
    case 'OFFER_VARIANT_NOT_FOUND':
    case 'ITEM_NOT_PURCHASABLE':
      return 'NOT_AVAILABLE';
    default:
      // a store that cannot sell now (suspended, subscription) and any other
      // refusal of the purchase rules: not available
      return err.getStatus() >= 400 && err.getStatus() < 500
        ? 'NOT_AVAILABLE'
        : null;
  }
}
