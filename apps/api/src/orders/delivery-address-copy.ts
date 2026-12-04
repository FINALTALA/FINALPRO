import { DeliveryZoneRegion } from '../../generated/prisma/client';

/**
 * «عنوان التوصيل» (2026-12-04): the delivery address of an order is a COPY
 * of the shopper's address taken at confirm (and on a change while the order
 * is PLACED) - never re-read from her address book, which she may edit or
 * archive later. PICKUP orders carry none (CHECK in SQL).
 *
 * Who reads it: the shopper (her own order), the store owner (any branch of
 * her store) and the order's own branch team - in the ORDER DETAILS only.
 * Never in a list, a queue row, a notification, an audit row or the prep
 * sheet, and it is never sent to anyone outside (there is no courier link).
 */

export interface AddressRowForCopy {
  label: string | null;
  lat: number;
  lng: number;
  landmarkNote: string | null;
  phoneNumber1: string;
  phoneNumber2: string | null;
  zone: DeliveryZoneRegion | null;
}

export function deliveryAddressCopy(a: AddressRowForCopy, at = new Date()) {
  return {
    deliveryAddressLabel: a.label,
    deliveryAddressLat: a.lat,
    deliveryAddressLng: a.lng,
    deliveryAddressLandmarkNote: a.landmarkNote,
    deliveryAddressPhone1: a.phoneNumber1,
    deliveryAddressPhone2: a.phoneNumber2,
    deliveryAddressZone: a.zone,
    deliveryAddressCapturedAt: at,
  };
}

/** What a PICKUP order (or one converted to pickup) carries: nothing. */
export const NO_DELIVERY_ADDRESS = {
  deliveryAddressLabel: null,
  deliveryAddressLat: null,
  deliveryAddressLng: null,
  deliveryAddressLandmarkNote: null,
  deliveryAddressPhone1: null,
  deliveryAddressPhone2: null,
  deliveryAddressZone: null,
  deliveryAddressCapturedAt: null,
} as const;

export interface OrderAddressCopyRow {
  fulfilmentMethod: string;
  deliveryAddressLabel: string | null;
  deliveryAddressLat: number | null;
  deliveryAddressLng: number | null;
  deliveryAddressLandmarkNote: string | null;
  deliveryAddressPhone1: string | null;
  deliveryAddressPhone2: string | null;
  deliveryAddressZone: string | null;
  deliveryAddressCapturedAt: Date | null;
}

/** The order's own address (DELIVERY with a copy), or null. */
export function deliveryAddressDto(o: OrderAddressCopyRow) {
  if (
    o.fulfilmentMethod !== 'DELIVERY' ||
    o.deliveryAddressCapturedAt === null ||
    o.deliveryAddressLat === null ||
    o.deliveryAddressLng === null
  ) {
    return null;
  }
  return {
    label: o.deliveryAddressLabel,
    lat: o.deliveryAddressLat,
    lng: o.deliveryAddressLng,
    landmark_note: o.deliveryAddressLandmarkNote,
    phone_number_1: o.deliveryAddressPhone1,
    phone_number_2: o.deliveryAddressPhone2,
    zone: o.deliveryAddressZone,
  };
}
