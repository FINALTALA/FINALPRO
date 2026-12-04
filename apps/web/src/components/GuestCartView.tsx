"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { EmptyState } from "@/components/States";
import {
  GUEST_LINE_LIMIT,
  type GuestCartLine,
  type GuestRefusal,
  removeGuestLine,
  retryGuestLine,
  setGuestQuantity,
  useGuestCart,
} from "@/lib/guestCart";
import { registerTranslations, translate } from "@/lib/i18n";
import { pickText } from "@/lib/localized";
import { loginHref } from "@/lib/loginRedirect";
import { fmt } from "@/lib/shopText";
import { useLang } from "@/lib/useLang";

registerTranslations({
  ar: {
    "guest.title": "سلتك على هذا الجهاز",
    "guest.note": "هذه سلة مؤقتة على هذا المتصفح فقط. لم يُحجز أي مخزون، والكمية والسعر والتوفر تُراجَع عند تسجيل الدخول.",
    "guest.approx_total": "المجموع التقريبي",
    "guest.approx_hint": "بحسب ما ظهر عند الإضافة - السعر النهائي يُحسب بعد تسجيل الدخول.",
    "guest.checkout": "إتمام الطلب - سجّلي الدخول",
    "guest.checkout_hint": "بعد الدخول تُضاف هذه المنتجات إلى سلتك ونخبرك بما لم يُضف.",
    "guest.empty": "سلتك فارغة",
    "guest.empty_hint": "اختاري اللون والمقاس من صفحة المنتج ثم أضيفيه هنا.",
    "guest.discover": "اكتشفي المنتجات",
    "guest.less": "إنقاص الكمية",
    "guest.more": "زيادة الكمية",
    "guest.remove": "حذف",
    "guest.limit": "الحد الأقصى {n} قطع من النسخة نفسها.",
    "guest.from": "من {store}",
    "refused.title": "لم يُضف إلى سلتك",
    "refused.hint": "بقيت هذه المنتجات على هذا الجهاز كما اخترتِها، ولم يُغيَّر شيء منها.",
    "refused.NOT_AVAILABLE": "لم يُضف لأنه لم يعد متاحاً للشراء.",
    "refused.SOLD_OUT": "لم يُضف لأنه لم يعد متاحاً (نفد).",
    "refused.QUANTITY_NOT_AVAILABLE": "لم يُضف لأن هذه الكمية غير متاحة حالياً - خفّضي الكمية ثم أعيدي المحاولة.",
    "refused.LINE_LIMIT_EXCEEDED": "لم يُضف لأن مجموعه مع سلتك يتجاوز {n} قطع من النسخة نفسها.",
    "refused.retry": "إعادة المحاولة",
    "refused.open": "فتح المنتج",
  },
  en: {
    "guest.title": "Your cart on this device",
    "guest.note": "This is a temporary cart in this browser only. No stock is held; the quantity, price and availability are checked when you sign in.",
    "guest.approx_total": "Approximate total",
    "guest.approx_hint": "As shown when added - the final price is worked out after you sign in.",
    "guest.checkout": "Check out - sign in",
    "guest.checkout_hint": "After you sign in these products join your cart and we tell you about any that couldn't.",
    "guest.empty": "Your cart is empty",
    "guest.empty_hint": "Choose a colour and size on a product page, then add it here.",
    "guest.discover": "Discover products",
    "guest.less": "Decrease quantity",
    "guest.more": "Increase quantity",
    "guest.remove": "Remove",
    "guest.limit": "At most {n} pieces of the same version.",
    "guest.from": "From {store}",
    "refused.title": "Not added to your cart",
    "refused.hint": "These stayed on this device exactly as you chose them; nothing was changed.",
    "refused.NOT_AVAILABLE": "Not added: it is no longer available to buy.",
    "refused.SOLD_OUT": "Not added: it is no longer available (sold out).",
    "refused.QUANTITY_NOT_AVAILABLE": "Not added: this quantity isn't available right now - lower it, then try again.",
    "refused.LINE_LIMIT_EXCEEDED": "Not added: with your cart it would be more than {n} pieces of the same version.",
    "refused.retry": "Try again",
    "refused.open": "Open the product",
  },
});

function LineInfo({ line }: { line: GuestCartLine }) {
  const lang = useLang();
  const t = (k: string) => translate(lang, k);
  const d = line.display;
  return (
    <div style={{ display: "flex", gap: 10, alignItems: "center", flex: 1 }}>
      {d.image_url && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={d.image_url} alt="" width={56} height={70} style={{ objectFit: "cover", borderRadius: 8 }} />
      )}
      <div style={{ flex: 1 }}>
        <Link href={d.href}>{pickText(lang, d.title_en, d.title_ar)}</Link>
        {(d.color_name || d.size_label) && (
          <div className="cart-line-variant">{[d.color_name, d.size_label].filter(Boolean).join(" / ")}</div>
        )}
        <div className="muted">{fmt(t("guest.from"), { store: d.store_name })}</div>
        {d.unit_price !== null && (
          <div className="muted">
            ≈ {d.unit_price} ₪ × {line.quantity}
          </div>
        )}
      </div>
    </div>
  );
}

function refusalText(reason: GuestRefusal, lang: "ar" | "en") {
  return fmt(translate(lang, `refused.${reason}`), { n: GUEST_LINE_LIMIT });
}

/** «سلة الزائرة»: the cart page of a visitor (no session). */
export function GuestCartView() {
  const lang = useLang();
  const t = (k: string) => translate(lang, k);
  const router = useRouter();
  const lines = useGuestCart();
  if (lines.length === 0) {
    return <EmptyState title={t("guest.empty")} message={t("guest.empty_hint")} actionHref="/discovery" actionLabel={t("guest.discover")} />;
  }
  const total = lines.reduce((sum, l) => sum + (l.display.unit_price ?? 0) * l.quantity, 0);
  return (
    <div className="cart-layout" data-testid="guest-cart">
      <div className="cart-lines" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <p className="notice-banner" role="note" data-testid="guest-cart-note">{t("guest.note")}</p>
        {lines.map((l) => (
          <div key={l.offer_variant_id} className="card cart-line" style={{ maxWidth: "none" }} data-testid="guest-line">
            <div className="cart-line-main" style={{ display: "flex", gap: 10, alignItems: "center" }}>
              <LineInfo line={l} />
            </div>
            <div className="cart-line-actions" style={{ display: "flex", gap: 10, alignItems: "center", marginTop: 10, flexWrap: "wrap" }}>
              <div className="guest-qty" role="group" aria-label={t("guest.title")}>
                <button type="button" aria-label={t("guest.less")} disabled={l.quantity <= 1} onClick={() => setGuestQuantity(l.offer_variant_id, l.quantity - 1)} data-testid="guest-less">−</button>
                <output aria-live="polite" data-testid="guest-qty">{l.quantity}</output>
                <button type="button" aria-label={t("guest.more")} disabled={l.quantity >= GUEST_LINE_LIMIT} onClick={() => setGuestQuantity(l.offer_variant_id, l.quantity + 1)} data-testid="guest-more">+</button>
              </div>
              <button className="button-link" onClick={() => removeGuestLine(l.offer_variant_id)} data-testid="guest-remove">{t("guest.remove")}</button>
            </div>
            {l.quantity >= GUEST_LINE_LIMIT && <p className="muted" style={{ margin: "8px 0 0" }}>{fmt(t("guest.limit"), { n: GUEST_LINE_LIMIT })}</p>}
            {l.refused && <p className="cart-line-note" role="alert" style={{ margin: "8px 0 0" }}>{refusalText(l.refused, lang)}</p>}
          </div>
        ))}
      </div>
      <div className="card cart-summary-card" style={{ maxWidth: "none" }}>
        <div className="cart-summary-total" style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}>
          <span>{t("guest.approx_total")}</span>
          <span className="product-card-price" data-testid="guest-total">≈ {total} ₪</span>
        </div>
        <p className="muted" style={{ marginTop: 0 }}>{t("guest.approx_hint")}</p>
        <button className="button button-block" onClick={() => router.push(loginHref("/cart"))} data-testid="guest-checkout">
          {t("guest.checkout")}
        </button>
        <p className="muted" style={{ marginBottom: 0 }}>{t("guest.checkout_hint")}</p>
      </div>
    </div>
  );
}

/**
 * After a sign-in merge: the visitor-cart lines the server did NOT add, with
 * the reason, exactly as she chose them (kept on this device until she
 * removes them or tries again).
 */
export function RefusedGuestLines({ onRetry }: { onRetry: () => void }) {
  const lang = useLang();
  const t = (k: string) => translate(lang, k);
  const refused = useGuestCart().filter((l) => l.refused);
  if (refused.length === 0) return null;
  return (
    <section className="card" style={{ maxWidth: "none" }} aria-labelledby="refused-title" data-testid="guest-refused">
      <h2 id="refused-title" style={{ fontSize: "1rem", margin: "0 0 4px" }}>{t("refused.title")}</h2>
      <p className="muted" style={{ marginTop: 0 }}>{t("refused.hint")}</p>
      {refused.map((l) => (
        <div key={l.offer_variant_id} className="cart-line" style={{ padding: "10px 0", borderTop: "1px solid rgba(0,0,0,.08)" }} data-testid="guest-refused-line" data-reason={l.refused ?? ""}>
          <LineInfo line={l} />
          <p className="cart-line-note" role="alert" style={{ margin: "6px 0" }}>{refusalText(l.refused!, lang)}</p>
          <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
            <div className="guest-qty" role="group">
              <button type="button" aria-label={t("guest.less")} disabled={l.quantity <= 1} onClick={() => setGuestQuantity(l.offer_variant_id, l.quantity - 1, true)}>−</button>
              <output aria-live="polite">{l.quantity}</output>
              <button type="button" aria-label={t("guest.more")} disabled={l.quantity >= GUEST_LINE_LIMIT} onClick={() => setGuestQuantity(l.offer_variant_id, l.quantity + 1, true)}>+</button>
            </div>
            <button className="button-link" onClick={() => { retryGuestLine(l.offer_variant_id); onRetry(); }} data-testid="guest-refused-retry">{t("refused.retry")}</button>
            <button className="button-link" onClick={() => removeGuestLine(l.offer_variant_id)} data-testid="guest-refused-remove">{t("guest.remove")}</button>
          </div>
        </div>
      ))}
    </section>
  );
}
