"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { ErrorBanner } from "@/components/States";
import { apiFetch, newIdempotencyKey } from "@/lib/api";
import { isUnauthorized } from "@/lib/apiErrors";
import { type Lang } from "@/lib/i18n";
import { useLang, useT } from "@/lib/useLang";
import { useSessionExpiredRedirect } from "@/lib/useSessionExpiredRedirect";
import { useHydrated, useSessionToken } from "@/lib/useSession";
import { loginRedirectHref } from "@/lib/loginRedirect";
import {
  RETURN_REASONS,
  type ReturnReason,
  type UiError,
  formatDateTime,
  formatMoney,
  returnReasonLabel,
  uiErrorText,
} from "@/lib/returns";
import ReturnBranchCard, { type ReturnBranch } from "@/components/returns/ReturnBranchCard";
import ReturnPieceCard, { type ReturnPiece } from "@/components/returns/ReturnPieceCard";

interface ReturnDto {
  id: string;
}

interface ExchangeOptionVariant {
  id: string;
  colour: string | null;
  size: string | null;
  price: number;
  available_at_branches: { branch_id: string }[];
  /** false only for an exchange-only store (the request then waits for it) */
  available?: boolean;
}

interface ExchangeOptionsDto {
  variants: ExchangeOptionVariant[];
  branches: { id: string; name: string }[];
}

/** «دورة الإرجاعات V1»: GET …/return-info - what the shopper sees before asking. */
interface ReturnInfo {
  eligible: boolean;
  reason_code: string | null;
  existing_return_id?: string | null;
  mode: "NO_RETURN" | "REFUND_ONLY" | "EXCHANGE_ONLY" | "BOTH" | null;
  payment_method: "COD" | "ONLINE";
  deadline_at: string | null;
  item: ReturnPiece & { unit_price: number };
  expected_refund: number;
  branch: ReturnBranch;
}

/** The variant's own colour/size values (store data, as written) and its price. */
function variantLabel(v: ExchangeOptionVariant, lang: Lang, fallback: string): string {
  const parts = [v.colour, v.size].filter(Boolean);
  return `${parts.length ? parts.join(" / ") : fallback} — ${formatMoney(v.price, lang)}`;
}

// Sprint 21/21b (FR-RET-001/002) + «دورة الإرجاعات V1» (2026-11-26): the
// customer's "طلب إرجاع/تبديل" form for one order item. Before anything is
// sent she sees the piece, the expected refund (returning in the branch is
// free), the last day to hand it in (14 days from delivery / pickup) and the
// ONE branch that receives it (address, opening hours). An exchange comes
// from that branch's stock only; with nothing available there, the refund is
// the option. Eligibility is decided server-side; this page only shows it.
export default function RequestReturnPage() {
  const params = useParams<{ orderId: string; itemId: string }>();
  const router = useRouter();
  const lang = useLang();
  const t = useT();
  const onExpired = useSessionExpiredRedirect();
  const hydrated = useHydrated();
  const token = useSessionToken();

  const [info, setInfo] = useState<ReturnInfo | null>(null);
  const [infoError, setInfoError] = useState<UiError | null>(null);
  // «التوصيل v2»: «وصل غير ما طلبت» from «طلباتي» opens the request with that reason
  // (the form renders only after hydration, so the first value never reaches the server HTML)
  const [reason, setReason] = useState<ReturnReason>(() =>
    typeof window !== "undefined" && new URLSearchParams(window.location.search).get("reason") === "WRONG_ITEM" ? "WRONG_ITEM" : "DAMAGED",
  );
  const [note, setNote] = useState("");
  const [photoUrlsRaw, setPhotoUrlsRaw] = useState("");
  const [outcome, setOutcome] = useState<"RETURN" | "EXCHANGE">("RETURN");
  const [options, setOptions] = useState<ExchangeOptionsDto | null>(null);
  const [optionsError, setOptionsError] = useState<UiError | null>(null);
  const [replacementVariantId, setReplacementVariantId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<UiError | null>(null);
  const [created, setCreated] = useState<ReturnDto | null>(null);

  const base = `/customers/me/orders/${params.orderId}/items/${params.itemId}`;

  useEffect(() => {
    if (!hydrated || !token) return;
    apiFetch<ReturnInfo>(`${base}/return-info`)
      .then((res) => {
        setInfo(res);
        if (res.mode === "EXCHANGE_ONLY") setOutcome("EXCHANGE");
      })
      .catch((err) => (isUnauthorized(err) ? onExpired() : setInfoError({ api: err })));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrated, token]);

  useEffect(() => {
    if (!hydrated || !token || outcome !== "EXCHANGE" || options || optionsError) return;
    apiFetch<ExchangeOptionsDto>(`${base}/exchange-options`)
      .then((res) => {
        setOptions(res);
        if (res.variants.length > 0) setReplacementVariantId(res.variants[0].id);
      })
      .catch((err) => (isUnauthorized(err) ? onExpired() : setOptionsError({ api: err })));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydrated, token, outcome]);

  if (!hydrated) {
    return (
      <div className="page-shell">
        <div className="skeleton" style={{ height: 200, width: "100%", maxWidth: 560 }} />
      </div>
    );
  }
  if (!token) {
    router.replace(loginRedirectHref());
    return null;
  }

  const noVariants = options !== null && options.variants.length === 0;
  // owner's correction: an exchange-only store never turns into a refund
  const canRefund = info?.mode === "REFUND_ONLY" || info?.mode === "BOTH";
  const exchangeOnly = info?.mode === "EXCHANGE_ONLY";
  const canExchange = info?.mode === "EXCHANGE_ONLY" || info?.mode === "BOTH";
  const noReplacement = outcome === "EXCHANGE" && noVariants;

  async function submit() {
    if (outcome === "EXCHANGE" && !replacementVariantId) {
      setError({ key: "ret.request.choose_replacement" });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const photo_urls = photoUrlsRaw
        .split(",")
        .map((u) => u.trim())
        .filter(Boolean);
      const result = await apiFetch<ReturnDto>(`${base}/returns`, {
        method: "POST",
        body: {
          reason,
          ...(note.trim() ? { reason_note: note.trim() } : {}),
          ...(photo_urls.length ? { photo_urls } : {}),
          desired_outcome: outcome,
          // the exchange happens at the order's own branch (the server decides it)
          ...(outcome === "EXCHANGE" ? { replacement_offer_variant_id: replacementVariantId } : {}),
        },
        idempotencyKey: newIdempotencyKey("return-submit"),
      });
      setCreated(result);
    } catch (err) {
      if (isUnauthorized(err)) {
        onExpired();
        return;
      }
      setError({ api: err });
    } finally {
      setBusy(false);
    }
  }

  if (created) {
    return (
      <div className="page-shell">
        <div className="card" style={{ maxWidth: 560 }}>
          <div className="notice-banner" role="status">
            {t(`ret.request.sent.${outcome}`)}
          </div>
          <Link href={`/returns/${created.id}`} className="button" style={{ marginTop: 8 }}>
            {t(`ret.request.track.${outcome}`)}
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="page-shell">
      <div className="top-bar">
        <h1 className="page-title" style={{ margin: 0 }}>{t("ret.request.title")}</h1>
        <Link href="/orders" className="button-link">{t("ret.my_orders")}</Link>
      </div>
      {error && <ErrorBanner message={uiErrorText(error, lang)} />}
      {infoError && <ErrorBanner message={uiErrorText(infoError, lang)} />}
      {!info && !infoError && <p className="muted">{t("ret.v1.req.loading")}</p>}

      {info && (
        <div className="sr-page">
          <section className="sr-card" aria-labelledby="sr-req-item">
            <h2 id="sr-req-item" className="sr-card-title">{t("ret.v1.items")}</h2>
            <ReturnPieceCard item={info.item} lang={lang} t={t} testId="return-request-item" />
            <dl className="sr-facts">
              <div>
                <dt>{t("ret.v1.expected")}</dt>
                <dd className="sr-amount" data-testid="return-request-amount">
                  {formatMoney(info.expected_refund, lang)}{" "}
                  <span className="sr-muted">· {t(`ret.v1.method.${info.payment_method === "ONLINE" ? "ONLINE_GATEWAY" : "COD_CASH"}`)}</span>
                </dd>
              </div>
              {info.deadline_at && (
                <div>
                  <dt>{t("ret.v1.deadline")}</dt>
                  <dd>
                    <time className="sr-deadline" dateTime={info.deadline_at} data-testid="return-request-deadline">
                      {formatDateTime(info.deadline_at, lang)}
                    </time>
                  </dd>
                </div>
              )}
            </dl>
            <p className="sr-muted">{t("ret.v1.req.window")}</p>
            <p className="sr-muted">{t("ret.v1.deadline_pending")}</p>
          </section>

          {!info.eligible ? (
            <section className="sr-card" role="alert" data-testid="return-request-ineligible">
              <h2 className="sr-card-title">{t("ret.v1.req.not_eligible")}</h2>
              <p className="sr-muted">{t(`ret.v1.req.reason.${info.reason_code ?? "NOT_YET_ARRIVED"}`)}</p>
              {info.existing_return_id && (
                <Link href={`/returns/${info.existing_return_id}`} className="button-link">
                  {t("ret.v1.req.open_existing")}
                </Link>
              )}
            </section>
          ) : (
            <>
              <ReturnBranchCard branch={info.branch} lang={lang} t={t} />
              <section className="sr-card" aria-labelledby="sr-req-form">
                <h2 id="sr-req-form" className="sr-card-title">{t("ret.v1.req.lead")}</h2>
                <div className="field">
                  <label htmlFor="ret-outcome">{t("ret.request.what")}</label>
                  <select id="ret-outcome" value={outcome} disabled={busy} onChange={(e) => setOutcome(e.target.value as "RETURN" | "EXCHANGE")}>
                    {canRefund && <option value="RETURN">{t("ret.request.outcome.RETURN")}</option>}
                    {canExchange && <option value="EXCHANGE">{t("ret.request.outcome.EXCHANGE")}</option>}
                  </select>
                </div>
                <div className="field">
                  <label htmlFor="ret-reason">{t("ret.request.reason")}</label>
                  <select id="ret-reason" value={reason} disabled={busy} onChange={(e) => setReason(e.target.value as ReturnReason)}>
                    {RETURN_REASONS.map((r) => (
                      <option key={r} value={r}>
                        {returnReasonLabel(r, lang)}
                      </option>
                    ))}
                  </select>
                </div>

                {outcome === "EXCHANGE" && (
                  <div className="field">
                    <label htmlFor="ret-replacement">{t("ret.request.replacement")}</label>
                    <p className="sr-muted">{t("ret.v1.req.exchange_branch")}</p>
                    {exchangeOnly && <p className="sr-muted" data-testid="return-request-exchange-only">{t("ret.v1.req.exchange_only_wait")}</p>}
                    {optionsError && <ErrorBanner message={uiErrorText(optionsError, lang)} />}
                    {!options && !optionsError && <p className="muted">{t("ret.request.loading_options")}</p>}
                    {noReplacement && (
                      <div className="sr-note" data-testid="return-request-no-replacement">
                        {t("ret.v1.req.no_replacement")}
                        {canRefund && (
                          <>
                            {" "}
                            <button type="button" className="button-link" onClick={() => setOutcome("RETURN")}>
                              {t("ret.request.outcome.RETURN")}
                            </button>
                          </>
                        )}
                      </div>
                    )}
                    {options && options.variants.length > 0 && (
                      <select id="ret-replacement" value={replacementVariantId} disabled={busy} onChange={(e) => setReplacementVariantId(e.target.value)}>
                        {options.variants.map((v) => (
                          <option key={v.id} value={v.id}>
                            {variantLabel(v, lang, t("ret.request.option_fallback"))}
                            {v.available === false ? ` (${t("ret.v1.req.unavailable_option")})` : ""}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                )}

                <div className="field">
                  <label htmlFor="ret-note">{t("ret.request.note")}</label>
                  <textarea id="ret-note" rows={3} value={note} disabled={busy} onChange={(e) => setNote(e.target.value)} />
                </div>
                <div className="field">
                  <label htmlFor="ret-photos">{t("ret.request.photos")}</label>
                  <input id="ret-photos" value={photoUrlsRaw} disabled={busy} onChange={(e) => setPhotoUrlsRaw(e.target.value)} placeholder="https://...,https://..." />
                </div>
                <button className="button" disabled={busy || noReplacement} onClick={submit} data-testid="return-request-send">
                  {busy ? t("ret.request.sending") : t(`ret.request.send.${outcome}`)}
                </button>
              </section>
            </>
          )}
        </div>
      )}
    </div>
  );
}
