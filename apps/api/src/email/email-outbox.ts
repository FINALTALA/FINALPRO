import { randomUUID } from 'crypto';
import { Prisma } from '../../generated/prisma/client';
import { EmailKind, OrderEmailKind } from './email-transport';

/**
 * «البريد والإشعارات الخارجية v1»: how an email is ASKED for. Each function
 * writes one email_outbox row in the caller's transaction (so the email
 * exists exactly when the fact it reports does) and sends nothing;
 * EmailOutboxRelayService sends later. The unique dedupeKey makes a repeat
 * of the same fact insert nothing, without aborting the transaction.
 */
type Tx = Prisma.TransactionClient;

/** An order message older than this is dropped, not sent late. */
export const ORDER_EMAIL_TTL_HOURS = 24;
const NOTICE_TTL_HOURS = 72;

const inHours = (h: number) => new Date(Date.now() + h * 3_600_000);

async function insert(
  tx: Tx,
  kind: EmailKind,
  row: Omit<Prisma.EmailOutboxCreateManyInput, 'kind'>,
): Promise<void> {
  await tx.emailOutbox.createMany({
    data: [{ kind, ...row }],
    skipDuplicates: true,
  });
}

/** A code email: the code itself is made when it is sent (EmailCodesService). */
export function enqueueCodeEmail(
  tx: Tx,
  kind: 'signup_code' | 'password_reset_code' | 'email_set_code',
  code: { id: string; userId: string | null; expiresAt: Date },
): Promise<void> {
  return insert(tx, kind, {
    dedupeKey: `code:${code.id}`,
    emailCodeId: code.id,
    userId: code.userId,
    expiresAt: code.expiresAt,
  });
}

/** To the address an account has just left. */
export function enqueueEmailChangedNotice(
  tx: Tx,
  input: { userId: string; oldAddress: string; emailCodeId: string },
): Promise<void> {
  return insert(tx, 'email_changed_notice', {
    dedupeKey: `email_changed:${input.emailCodeId}`,
    userId: input.userId,
    toAddress: input.oldAddress,
    expiresAt: inHours(NOTICE_TTL_HOURS),
  });
}

/** To the owner of an address someone else tried to attach to an account. */
export function enqueueAddressInUseNotice(
  tx: Tx,
  ownerUserId: string,
): Promise<void> {
  return insert(tx, 'address_in_use_notice', {
    dedupeKey: `address_in_use:${randomUUID()}`,
    userId: ownerUserId,
    expiresAt: inHours(NOTICE_TTL_HOURS),
  });
}

/**
 * The order events that also go out by email - the ones that tell the
 * shopper her order's state changed. Left out on purpose: reminders,
 * repeated confirmation requests, new delivery times, dispute results,
 * review invitations, returns, and everything about favourites or stores.
 */
const ORDER_EVENT_KINDS: Record<string, OrderEmailKind> = {
  'branch_order.placed': 'order_placed',
  'branch_order.ready_for_pickup': 'order_ready_for_pickup',
  'branch_order.sent': 'order_sent',
  'branch_order.delivered_confirm_requested': 'order_confirm_receipt',
  'branch_order.cancelled': 'order_cancelled',
  'branch_order.delivery_failed': 'order_delivery_failed',
  'branch_order.refund_approved': 'order_refund_approved',
  'branch_order.refund_automatic': 'order_refund_automatic',
};

/**
 * Called by the notification relay in the transaction that has just created
 * the shopper's in-app notification. Nothing happens for other events or
 * for an account without a verified email. One checkout = one confirmation,
 * however many stores it was split between.
 */
export async function enqueueOrderEmail(
  tx: Tx,
  event: {
    outboxEventId: string;
    eventType: string;
    recipientUserId: string;
    branchOrderId: string;
    singleItem: boolean;
  },
): Promise<void> {
  const base = ORDER_EVENT_KINDS[event.eventType];
  if (!base) return;
  const recipient = await tx.user.findFirst({
    where: {
      id: event.recipientUserId,
      emailNormalized: { not: null },
      emailVerifiedAt: { not: null },
    },
    select: { id: true },
  });
  const order = recipient
    ? await tx.branchOrder.findUnique({
        where: { id: event.branchOrderId },
        select: { customerOrderId: true },
      })
    : null;
  if (!order) return;
  const kind =
    base === 'order_cancelled' && event.singleItem
      ? 'order_item_cancelled'
      : base;
  await insert(tx, kind, {
    dedupeKey:
      kind === 'order_placed'
        ? `order_placed:${order.customerOrderId}`
        : `order_event:${event.outboxEventId}`,
    userId: event.recipientUserId,
    customerOrderId: order.customerOrderId,
    branchOrderId: kind === 'order_placed' ? null : event.branchOrderId,
    expiresAt: inHours(ORDER_EMAIL_TTL_HOURS),
  });
}
