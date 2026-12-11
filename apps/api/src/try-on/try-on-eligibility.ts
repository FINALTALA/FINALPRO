/**
 * «اعتماد تجربة الملابس للأدمن - VTON الجامعي» V1 - the eligibility rules,
 * pure (no database), shared by the admin list, every decision and the
 * signed-in shopper read. One place decides what "eligible" means:
 *
 *  an OFFER is eligible when
 *    - it is in the PUBLISHED trend.look of TRENDING (NOT_IN_LOOK);
 *    - it is public: ACTIVE (OFFER_NOT_ACTIVE), no open platform hold
 *      (OFFER_HELD), its store ACTIVE and published (STORE_NOT_PUBLIC) with
 *      an active subscription (SUBSCRIPTION_INACTIVE) - the same rule as the
 *      public cards, cart, checkout and trend.look itself;
 *    - it is never a kids' product: the KIDS audience or the KIDS_CLOTHING
 *      template (KIDS_PRODUCT);
 *    - it is an upper garment this feature supports: the template is
 *      TOPS_SHIRTS or COATS_JACKETS AND every taxonomy category of the
 *      product is one of TOPS (tops & blouses), BLOUSES_MEN (men's tops),
 *      JACKETS, COATS - so a T-shirt, shirt, hoodie, knitwear, set or dress
 *      is not (CATEGORY_NOT_SUPPORTED);
 *  a COLOUR of it is eligible when it has a real PRIMARY image
 *  (NO_PRIMARY_PHOTO);
 *  an APPROVAL stays valid while all of the above hold AND the colour's
 *  primary photo is still the one reviewed (PHOTO_CHANGED).
 */

export const TRY_ON_UPPER_TEMPLATES: readonly string[] = [
  'TOPS_SHIRTS',
  'COATS_JACKETS',
];
export const TRY_ON_UPPER_CATEGORIES: readonly string[] = [
  'TOPS',
  'BLOUSES_MEN',
  'JACKETS',
  'COATS',
];

export type TryOnOfferReason =
  | 'NOT_IN_LOOK'
  | 'OFFER_NOT_ACTIVE'
  | 'OFFER_HELD'
  | 'STORE_NOT_PUBLIC'
  | 'SUBSCRIPTION_INACTIVE'
  | 'KIDS_PRODUCT'
  | 'CATEGORY_NOT_SUPPORTED';
export type TryOnColorReason = 'NO_PRIMARY_PHOTO';
export type TryOnLapseReason =
  TryOnOfferReason | TryOnColorReason | 'PHOTO_CHANGED';

export interface TryOnOfferFacts {
  inLook: boolean;
  status: string;
  held: boolean;
  storeActive: boolean;
  storePublished: boolean;
  subscriptionActive: boolean;
  categoryTemplate: string | null;
  categoryCodes: string[];
  audiences: string[];
}

/** Every reason the offer is not eligible, in a fixed order ([] = eligible). */
export function offerReasons(f: TryOnOfferFacts): TryOnOfferReason[] {
  const out: TryOnOfferReason[] = [];
  if (!f.inLook) out.push('NOT_IN_LOOK');
  if (f.status !== 'ACTIVE') out.push('OFFER_NOT_ACTIVE');
  if (f.held) out.push('OFFER_HELD');
  const storePublic = f.storeActive && f.storePublished;
  if (!storePublic) out.push('STORE_NOT_PUBLIC');
  else if (!f.subscriptionActive) out.push('SUBSCRIPTION_INACTIVE');
  if (f.audiences.includes('KIDS') || f.categoryTemplate === 'KIDS_CLOTHING') {
    out.push('KIDS_PRODUCT');
  }
  const upperTemplate =
    !!f.categoryTemplate && TRY_ON_UPPER_TEMPLATES.includes(f.categoryTemplate);
  const upperCategories =
    f.categoryCodes.length > 0 &&
    f.categoryCodes.every((c) => TRY_ON_UPPER_CATEGORIES.includes(c));
  if (!upperTemplate || !upperCategories) out.push('CATEGORY_NOT_SUPPORTED');
  return out;
}

export interface TryOnMediaRow {
  id: string;
  url: string;
  kind: string;
  mediaType: string;
  sortOrder: number;
}

/**
 * The colour's primary photo: its versions in their own order (oldest
 * first), the first one with a PRIMARY image - the same image the product
 * page opens that colour with. null = the colour has none.
 */
export function colorPrimaryPhoto(
  variants: { media: TryOnMediaRow[] }[],
): string | null {
  for (const v of variants) {
    const primary = v.media
      .filter(
        (m) =>
          m.kind === 'PRIMARY' &&
          m.mediaType === 'IMAGE' &&
          typeof m.url === 'string' &&
          m.url.trim() !== '',
      )
      .sort((a, b) => a.sortOrder - b.sortOrder || (a.id < b.id ? -1 : 1))[0];
    if (primary) return primary.url;
  }
  return null;
}

export function colorReasons(primary: string | null): TryOnColorReason[] {
  return primary ? [] : ['NO_PRIMARY_PHOTO'];
}

/** Why a live approval no longer holds ([] = it still does). */
export function approvalLapse(
  offer: TryOnOfferReason[],
  color: TryOnColorReason[],
  reviewedUrl: string,
  currentPrimary: string | null,
): TryOnLapseReason[] {
  const out: TryOnLapseReason[] = [...offer, ...color];
  if (currentPrimary && currentPrimary !== reviewedUrl)
    out.push('PHOTO_CHANGED');
  return out;
}
