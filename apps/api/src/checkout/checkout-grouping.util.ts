/**
 * «سلامة السلة والحجز واختيار الفرع» (2026-12-03) - replaces the Sprint 10
 * automatic split. ONE group per store, always: the selected items of a
 * store are fulfilled together by ONE branch the shopper chooses, among the
 * branches that can prepare EVERY one of them in the requested quantity.
 * When no single branch can, the group is blocked
 * (NO_SINGLE_BRANCH_FOR_STORE): nothing of that store is held or ordered,
 * its lines stay in the cart, and the shopper lowers a quantity or removes a
 * product. Items are never moved to other branches, and no branch is chosen
 * for her.
 *
 * Pure and DB-free: the service layer resolves the cart lines and the live
 * branch availability, this only decides the groups - the same function for
 * quote() (what she is shown) and reserve() (what the server accepts).
 *
 * Branch order (the first one is offered as «فرع متاح») is deliberately NOT
 * distance-based - there is no reliable geo data to compute proximity - but
 * a documented, deterministic order (branch createdAt ascending, then id),
 * never presented as "nearest".
 */

export interface GroupingItem {
  cartItemId: string;
  vendorId: string;
  offerVariantId: string;
  quantity: number;
}

export interface BranchAvailability {
  branchId: string;
  /** branch.quantity - branch.reservedQuantity, live at read time. */
  availableQuantity: number;
  createdAt: Date;
}

export type GroupBlockedReason = 'NO_SINGLE_BRANCH_FOR_STORE';

export interface FormedGroup {
  vendorId: string;
  cartItemIds: string[];
  /** Branches that can prepare every item of the group, in order; empty = blocked. */
  eligibleBranchIds: string[];
  blockedReason: GroupBlockedReason | null;
}

export interface UnavailableItem {
  cartItemId: string;
  /** No sellable branch of its store has this quantity at all. */
  reason: 'NO_BRANCH_HAS_SUFFICIENT_STOCK';
}

export interface GroupingResult {
  groups: FormedGroup[];
  unavailableItems: UnavailableItem[];
}

function sortBranchesDeterministically(
  branchIds: string[],
  availabilityByBranch: Map<string, BranchAvailability>,
): string[] {
  return [...branchIds].sort((a, b) => {
    const av = availabilityByBranch.get(a)!;
    const bv = availabilityByBranch.get(b)!;
    const byCreatedAt = av.createdAt.getTime() - bv.createdAt.getTime();
    if (byCreatedAt !== 0) return byCreatedAt;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/** The branches that can prepare EVERY item of one store, in order. */
export function branchesCoveringAll(
  items: GroupingItem[],
  availability: Map<string, BranchAvailability[]>,
): string[] {
  const coverage = new Map<string, BranchAvailability>();
  for (const item of items) {
    for (const b of availability.get(item.offerVariantId) ?? []) {
      coverage.set(b.branchId, b);
    }
  }
  // the same variant twice in a group is summed (two lines, one branch)
  const needed = new Map<string, number>();
  for (const item of items) {
    needed.set(
      item.offerVariantId,
      (needed.get(item.offerVariantId) ?? 0) + item.quantity,
    );
  }
  const covering = [...coverage.keys()].filter((branchId) =>
    [...needed].every(([variantId, quantity]) => {
      const b = (availability.get(variantId) ?? []).find(
        (x) => x.branchId === branchId,
      );
      return !!b && b.availableQuantity >= quantity;
    }),
  );
  return sortBranchesDeterministically(covering, coverage);
}

export function groupOneVendor(
  vendorId: string,
  items: GroupingItem[],
  availability: Map<string, BranchAvailability[]>,
): { groups: FormedGroup[]; unavailableItems: UnavailableItem[] } {
  const eligibleBranchIds = branchesCoveringAll(items, availability);
  // which lines no branch can supply even on their own (named to her,
  // never with a quantity) - only when the group is blocked
  const unavailableItems: UnavailableItem[] =
    eligibleBranchIds.length > 0
      ? []
      : items
          .filter(
            (item) =>
              !(availability.get(item.offerVariantId) ?? []).some(
                (b) => b.availableQuantity >= item.quantity,
              ),
          )
          .map((item) => ({
            cartItemId: item.cartItemId,
            reason: 'NO_BRANCH_HAS_SUFFICIENT_STOCK' as const,
          }));
  return {
    groups: [
      {
        vendorId,
        cartItemIds: items.map((i) => i.cartItemId),
        eligibleBranchIds,
        blockedReason:
          eligibleBranchIds.length > 0 ? null : 'NO_SINGLE_BRANCH_FOR_STORE',
      },
    ],
    unavailableItems,
  };
}

export function groupByVendorAndBranch(
  items: GroupingItem[],
  availabilityByVariant: Map<string, BranchAvailability[]>,
): GroupingResult {
  const byVendor = new Map<string, GroupingItem[]>();
  for (const item of items) {
    const list = byVendor.get(item.vendorId) ?? [];
    list.push(item);
    byVendor.set(item.vendorId, list);
  }
  const groups: FormedGroup[] = [];
  const unavailableItems: UnavailableItem[] = [];
  for (const [vendorId, vendorItems] of byVendor) {
    const result = groupOneVendor(vendorId, vendorItems, availabilityByVariant);
    groups.push(...result.groups);
    unavailableItems.push(...result.unavailableItems);
  }
  return { groups, unavailableItems };
}
