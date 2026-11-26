"use client";

import { exactTime, relativeTime, statusKey, type TimelineActor, type TimelineEvent } from "@/lib/branchOrders";
import { fillBo } from "@/lib/branchOrdersText";
import { cancelReasonLabel } from "@/lib/cancelReasons";
import type { Lang } from "@/lib/i18n";

/** Who did it, in words - only what the server let this viewer see. */
export function actorLabel(a: TimelineActor, t: (k: string) => string): { who: string; extra: string | null } {
  switch (a.kind) {
    case "system":
    case "customer":
    case "platform":
    case "employee_other_branch":
      return { who: t(`bo.actor.${a.kind}`), extra: null };
    case "owner":
      return { who: a.name ? `${a.name} · ${t("bo.actor.owner")}` : t("bo.actor.owner"), extra: null };
    case "employee": {
      const who = a.name ? `${a.name} · ${t("bo.actor.employee")}` : t("bo.actor.employee");
      const parts: string[] = [];
      if (a.branch_name) parts.push(fillBo(t("bo.actor.branch"), { b: a.branch_name }));
      if (a.other_branch) parts.push(t("bo.actor.other_branch"));
      return { who, extra: parts.length ? parts.join(" · ") : null };
    }
    case "unrecorded":
    default:
      return {
        who: "name" in a && a.name ? `${a.name} · ${t("bo.actor.unrecorded")}` : t("bo.actor.unrecorded"),
        extra: null,
      };
  }
}

function Arrow() {
  return (
    <svg className="bo-arrow" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 12h14M13 6l6 6-6 6" />
    </svg>
  );
}

/** The order's activity, newest first: who (role and branch AT THAT TIME), what, when. */
/** «التوصيل v2» (package B): delivery steps that carry a code / a note / a new time. */
const DELIVERY_KINDS = new Set<string>([
  "delivery_confirmed",
  "delivery_failure",
  "rescheduled_by_store",
  "rescheduled_by_customer",
  "return_pending",
  "parcel_returned",
  "returned_order_closed",
  "handover_missed",
  "dispute_resolved",
]);

export default function OrderTimeline({
  events,
  truncated,
  lang,
  t,
}: {
  events: TimelineEvent[] | null;
  truncated: boolean;
  lang: Lang;
  t: (k: string) => string;
}) {
  if (!events) return <div className="skeleton" style={{ height: 80, width: "100%" }} />;
  if (events.length === 0) return <p className="bo-muted">{t("bo.tl.empty")}</p>;
  return (
    <>
      <ol className="bo-timeline" data-testid="bo-timeline">
        {events.map((e) => {
          const { who, extra } = actorLabel(e.actor, t);
          return (
            <li key={e.id} className="bo-tl-item" data-testid="bo-tl-item" data-kind={e.kind}>
              <span className="bo-tl-dot" aria-hidden="true" />
              <div className="bo-tl-body">
                <p className="bo-tl-what">
                  <strong>{t(`bo.tl.${e.kind}`)}</strong>
                  {/* phase 2: which checklist item */}
                  {(e.kind === "prep_check" || e.kind === "prep_uncheck") && e.item && (
                    <span className="bo-muted" data-testid="bo-tl-item-name">{t(`bo.prep.item.${e.item}`)}</span>
                  )}
                  {/* 2026-11-25: which rule made it late */}
                  {e.kind === "delay_detected" && e.causes && e.causes.length > 0 && (
                    <span className="bo-muted" data-testid="bo-tl-causes">{e.causes.map((c) => t(`bo.tl.cause.${c}`)).join(" · ")}</span>
                  )}
                  {e.kind === "status" && e.from_status && e.to_status && (
                    <span className="bo-tl-change">
                      <span className="visually-hidden">
                        {fillBo(t("bo.status_from_to"), { a: t(statusKey(e.from_status)), b: t(statusKey(e.to_status)) })}
                      </span>
                      <span className={`bo-chip is-${e.from_status.toLowerCase()}`} aria-hidden="true">{t(statusKey(e.from_status))}</span>
                      <Arrow />
                      <span className={`bo-chip is-${e.to_status.toLowerCase()}`} aria-hidden="true">{t(statusKey(e.to_status))}</span>
                    </span>
                  )}
                </p>
                <p className="bo-tl-who" data-testid="bo-tl-actor">
                  <span dir="auto">{who}</span>
                  {extra && <span className="bo-muted"> · {extra}</span>}
                </p>
                {e.reason && <p className="bo-tl-reason" dir="auto">{fillBo(t("bo.tl.reason"), { r: e.reason })}</p>}
                {/* 2026-11-25: the store's cancellation decision */}
                {e.kind === "cancel_details" && cancelReasonLabel(e.reason_code, lang) && (
                  <p className="bo-tl-reason" data-testid="bo-tl-cancel-code">{fillBo(t("bo.tl.reason"), { r: cancelReasonLabel(e.reason_code, lang)! })}</p>
                )}
                {e.kind === "cancel_details" && e.reason_note && <p className="bo-tl-reason" dir="auto">{fillBo(t("bo.tl.note"), { r: e.reason_note })}</p>}
                {/* «التوصيل v2»: the closed code of a delivery step, the new time, its note */}
                {DELIVERY_KINDS.has(e.kind) && e.reason_code && (
                  <p className="bo-tl-reason" data-testid="bo-tl-dv-code">{fillBo(t("bo.tl.reason"), { r: t(`bo.dv.code.${e.reason_code}`) })}</p>
                )}
                {DELIVERY_KINDS.has(e.kind) && e.to_date && (
                  <p className="bo-tl-reason">{fillBo(t("bo.dv.tl.moved"), { from: e.from_date ?? "—", to: e.to_date })}</p>
                )}
                {DELIVERY_KINDS.has(e.kind) && e.reason_note && <p className="bo-tl-reason" dir="auto">{fillBo(t("bo.tl.note"), { r: e.reason_note })}</p>}
                <p className="bo-tl-when">
                  <time dateTime={e.at} title={exactTime(e.at, lang)}>{relativeTime(e.at, lang)}</time>
                  <span className="bo-muted"> · {exactTime(e.at, lang)}</span>
                </p>
              </div>
            </li>
          );
        })}
      </ol>
      {truncated && <p className="bo-muted">{t("bo.tl.truncated")}</p>}
    </>
  );
}
