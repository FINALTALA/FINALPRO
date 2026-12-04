import {
  BranchAvailability,
  GroupingItem,
  groupByVendorAndBranch,
} from './checkout-grouping.util';

function avail(
  branchId: string,
  availableQuantity: number,
  createdAt = new Date('2026-01-01'),
): BranchAvailability {
  return { branchId, availableQuantity, createdAt };
}

describe('checkout-grouping.util', () => {
  it('forms one group when a single branch covers every item of a vendor', () => {
    const items: GroupingItem[] = [
      { cartItemId: 'ci1', vendorId: 'v1', offerVariantId: 'ov1', quantity: 2 },
      { cartItemId: 'ci2', vendorId: 'v1', offerVariantId: 'ov2', quantity: 1 },
    ];
    const availability = new Map([
      ['ov1', [avail('bA', 5), avail('bB', 1)]],
      ['ov2', [avail('bA', 3)]],
    ]);
    const { groups, unavailableItems } = groupByVendorAndBranch(
      items,
      availability,
    );
    expect(unavailableItems).toEqual([]);
    expect(groups).toHaveLength(1);
    expect(groups[0].blockedReason).toBeNull();
    expect(groups[0].cartItemIds.sort()).toEqual(['ci1', 'ci2']);
    // bA covers both, bB only covers ov1 (and not enough for ov2 at all) - only bA is eligible.
    expect(groups[0].eligibleBranchIds).toEqual(['bA']);
  });

  it('lists every branch that individually covers 100% of a vendor selection, suggested first by createdAt', () => {
    const items: GroupingItem[] = [
      { cartItemId: 'ci1', vendorId: 'v1', offerVariantId: 'ov1', quantity: 1 },
    ];
    const availability = new Map([
      [
        'ov1',
        [
          avail('newer', 5, new Date('2026-02-01')),
          avail('older', 5, new Date('2026-01-01')),
        ],
      ],
    ]);
    const { groups } = groupByVendorAndBranch(items, availability);
    expect(groups[0].eligibleBranchIds).toEqual(['older', 'newer']);
  });

  it('never splits a store: no branch covers everything -> ONE blocked group, nothing moved to other branches', () => {
    const items: GroupingItem[] = [
      { cartItemId: 'ci1', vendorId: 'v1', offerVariantId: 'ov1', quantity: 5 },
      { cartItemId: 'ci2', vendorId: 'v1', offerVariantId: 'ov2', quantity: 5 },
    ];
    // No branch has both at sufficient quantity - bA only covers ov1, bB only covers ov2.
    const availability = new Map([
      ['ov1', [avail('bA', 10), avail('bB', 2)]],
      ['ov2', [avail('bA', 2), avail('bB', 10)]],
    ]);
    const { groups, unavailableItems } = groupByVendorAndBranch(
      items,
      availability,
    );
    expect(groups).toHaveLength(1);
    expect(groups[0].cartItemIds).toEqual(['ci1', 'ci2']);
    expect(groups[0].eligibleBranchIds).toEqual([]);
    expect(groups[0].blockedReason).toBe('NO_SINGLE_BRANCH_FOR_STORE');
    // each line alone is available somewhere - none is named unavailable
    expect(unavailableItems).toEqual([]);
  });

  it('names a line no branch can supply at all, and blocks its store group (never silently dropped)', () => {
    const items: GroupingItem[] = [
      {
        cartItemId: 'ci1',
        vendorId: 'v1',
        offerVariantId: 'ov1',
        quantity: 100,
      },
      { cartItemId: 'ci2', vendorId: 'v1', offerVariantId: 'ov2', quantity: 1 },
    ];
    const availability = new Map([
      ['ov1', [avail('bA', 2)]],
      ['ov2', [avail('bA', 5)]],
    ]);
    const { groups, unavailableItems } = groupByVendorAndBranch(
      items,
      availability,
    );
    expect(unavailableItems).toEqual([
      { cartItemId: 'ci1', reason: 'NO_BRANCH_HAS_SUFFICIENT_STOCK' },
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].cartItemIds).toEqual(['ci1', 'ci2']);
    expect(groups[0].blockedReason).toBe('NO_SINGLE_BRANCH_FOR_STORE');
  });

  it('two lines of the same version are summed for one branch', () => {
    const items: GroupingItem[] = [
      { cartItemId: 'ci1', vendorId: 'v1', offerVariantId: 'ov1', quantity: 3 },
      { cartItemId: 'ci2', vendorId: 'v1', offerVariantId: 'ov1', quantity: 3 },
    ];
    const availability = new Map([['ov1', [avail('bA', 5), avail('bB', 6)]]]);
    const { groups } = groupByVendorAndBranch(items, availability);
    expect(groups[0].eligibleBranchIds).toEqual(['bB']);
  });

  it('keeps different vendors in entirely separate groups (PDR-004: one BranchOrder is always one vendor)', () => {
    const items: GroupingItem[] = [
      { cartItemId: 'ci1', vendorId: 'v1', offerVariantId: 'ov1', quantity: 1 },
      { cartItemId: 'ci2', vendorId: 'v2', offerVariantId: 'ov2', quantity: 1 },
    ];
    const availability = new Map([
      ['ov1', [avail('bA', 5)]],
      ['ov2', [avail('bC', 5)]],
    ]);
    const { groups } = groupByVendorAndBranch(items, availability);
    expect(groups).toHaveLength(2);
    expect(new Set(groups.map((g) => g.vendorId))).toEqual(
      new Set(['v1', 'v2']),
    );
  });

  it('another store in the same cart is never affected by a blocked one', () => {
    const items: GroupingItem[] = [
      { cartItemId: 'ci1', vendorId: 'v1', offerVariantId: 'ov1', quantity: 5 },
      { cartItemId: 'ci2', vendorId: 'v1', offerVariantId: 'ov2', quantity: 5 },
      { cartItemId: 'ci3', vendorId: 'v2', offerVariantId: 'ov3', quantity: 1 },
    ];
    const availability = new Map([
      ['ov1', [avail('bA', 10)]],
      ['ov2', [avail('bB', 10)]],
      ['ov3', [avail('bC', 1)]],
    ]);
    const { groups } = groupByVendorAndBranch(items, availability);
    const v1 = groups.find((g) => g.vendorId === 'v1')!;
    const v2 = groups.find((g) => g.vendorId === 'v2')!;
    expect(v1.blockedReason).toBe('NO_SINGLE_BRANCH_FOR_STORE');
    expect(v2.blockedReason).toBeNull();
    expect(v2.eligibleBranchIds).toEqual(['bC']);
  });
});
