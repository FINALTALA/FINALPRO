import { EmailMessage, OrderEmailKind } from './email-transport';
import { EmailLanguage, emailPage, STORES, webLink } from './email-page';

/**
 * «إشعارات المعاملات»: what an order email says - the store's name, what
 * happened, and a link to the order. Never an address, a phone, a price, a
 * pickup code or a reason someone typed. A refund is described only as what
 * the order records, never as money already received. Layout: email-page.ts
 * (the store name(s) in bold; the «عرض الطلب» button only with a public
 * https WEB_PUBLIC_BASE_URL, otherwise a pointer to «طلباتي» instead).
 */
type Words = { subject: string; line: string };

const JOIN = { ar: '، ', en: ', ' } as const;

const WORDS: Record<
  OrderEmailKind,
  Record<EmailLanguage, (stores: string) => Words>
> = {
  order_placed: {
    ar: (s) => ({
      subject: 'استلمنا طلبك',
      line: `وصل طلبك إلى: ${s}. سنخبرك عندما تتغيّر حالته.`,
    }),
    en: (s) => ({
      subject: 'We received your order',
      line: `Your order reached: ${s}. We will tell you when its status changes.`,
    }),
  },
  order_ready_for_pickup: {
    ar: (s) => ({
      subject: 'طلبك جاهز للاستلام',
      line: `جهّز ${s} طلبك، ويمكنك استلامه من الفرع. ستجدين رمز الاستلام في صفحة الطلب.`,
    }),
    en: (s) => ({
      subject: 'Your order is ready for pickup',
      line: `${s} prepared your order and you can collect it from the branch. The pickup code is on your order page.`,
    }),
  },
  order_sent: {
    ar: (s) => ({
      subject: 'طلبك في الطريق إليك',
      line: `سلّم ${s} طلبك للتوصيل.`,
    }),
    en: (s) => ({
      subject: 'Your order is on its way',
      line: `${s} handed your order over for delivery.`,
    }),
  },
  order_confirm_receipt: {
    ar: (s) => ({
      subject: 'هل وصلك طلبك؟',
      line: `سجّل ${s} أن طلبك وصل. أكّدي الاستلام من صفحة الطلب، أو أبلغينا إن لم يصلك.`,
    }),
    en: (s) => ({
      subject: 'Did your order arrive?',
      line: `${s} marked your order as delivered. Confirm it on your order page, or tell us if it did not arrive.`,
    }),
  },
  order_cancelled: {
    ar: (s) => ({
      subject: 'أُلغي طلبك',
      line: `أُلغي طلبك من ${s}. التفاصيل في صفحة الطلب.`,
    }),
    en: (s) => ({
      subject: 'Your order was cancelled',
      line: `Your order from ${s} was cancelled. The details are on your order page.`,
    }),
  },
  order_item_cancelled: {
    ar: (s) => ({
      subject: 'أُلغي منتج من طلبك',
      line: `أُلغي منتج واحد من طلبك من ${s}. التفاصيل في صفحة الطلب.`,
    }),
    en: (s) => ({
      subject: 'An item in your order was cancelled',
      line: `One item in your order from ${s} was cancelled. The details are on your order page.`,
    }),
  },
  order_delivery_failed: {
    ar: (s) => ({
      subject: 'تعذّر توصيل طلبك',
      line: `لم ينجح توصيل طلبك من ${s}. الخطوات المتاحة في صفحة الطلب.`,
    }),
    en: (s) => ({
      subject: 'Your order could not be delivered',
      line: `The delivery of your order from ${s} did not succeed. Your options are on the order page.`,
    }),
  },
  order_refund_approved: {
    ar: (s) => ({
      subject: 'تمت الموافقة على استرداد مبلغ طلبك',
      line: `تمت الموافقة على استرداد مبلغ طلبك من ${s}. التفاصيل في صفحة الطلب.`,
    }),
    en: (s) => ({
      subject: 'The refund for your order was approved',
      line: `The refund for your order from ${s} was approved. The details are on your order page.`,
    }),
  },
  order_refund_automatic: {
    ar: (s) => ({
      subject: 'أُغلق طلبك وسُجّل استرداد مبلغه',
      line: `لم يكتمل توصيل طلبك من ${s} ضمن المهلة، فأُغلق وسُجّل استرداد مبلغه. التفاصيل في صفحة الطلب.`,
    }),
    en: (s) => ({
      subject: 'Your order was closed and a refund was recorded',
      line: `Your order from ${s} was not delivered in time, so it was closed and a refund was recorded. The details are on your order page.`,
    }),
  },
};

const EYEBROW: Record<EmailLanguage, { placed: string; update: string }> = {
  ar: { placed: 'تأكيد الطلب', update: 'تحديث الطلب' },
  en: { placed: 'Order confirmation', update: 'Order update' },
};

const NO_LINK_NOTE: Record<EmailLanguage, string> = {
  ar: 'تجدين طلبك في «طلباتي» داخل حسابك في VIA.',
  en: 'You can find your order under "My orders" in your VIA account.',
};

export function orderEmail(input: {
  kind: OrderEmailKind;
  to: string;
  stores: string[];
  /** null: the confirmation, which covers the whole checkout */
  branchOrderId: string | null;
  language: EmailLanguage;
}): EmailMessage {
  const language = input.language;
  // the line keeps a marker where the store name(s) go (bold in the HTML)
  const { subject, line } = WORDS[input.kind][language](STORES);
  const url = webLink(
    input.branchOrderId
      ? `/cart?tab=orders&order=${encodeURIComponent(input.branchOrderId)}`
      : '/cart?tab=orders',
  );
  return {
    kind: input.kind,
    to: input.to,
    subject,
    ...emailPage({
      language,
      variant: 'order',
      eyebrow:
        input.kind === 'order_placed'
          ? EYEBROW[language].placed
          : EYEBROW[language].update,
      title: subject,
      lines: [line],
      stores: input.stores.join(JOIN[language]),
      notes: url ? [] : [NO_LINK_NOTE[language]],
      button: url && {
        label: language === 'ar' ? 'عرض الطلب' : 'View the order',
        url,
      },
    }),
  };
}
