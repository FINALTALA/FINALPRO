"use client";

import type { Lang } from "@/lib/i18n";
import { fmt, formatDateTime } from "@/lib/returns";
import "./shopperReturn.css";

export interface BranchDay {
  date: string;
  periods: { open: string; close: string; closed: boolean }[];
}

/** «دورة الإرجاعات V1»: the one branch that receives the return (server: return-views.ts branchForReturn). */
export interface ReturnBranch {
  id: string;
  name: string;
  address: string | null;
  map_url?: string | null;
  receives_returns?: boolean;
  opening?: { open_now: boolean | null; open_until: string | null; next_open_at: string | null } | null;
  days?: BranchDay[];
  hours_set?: boolean;
}

const timeOf = (iso: string, lang: Lang) =>
  new Date(iso).toLocaleTimeString(lang === "en" ? "en" : "ar", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Hebron" });

function dayName(date: string, lang: Lang, t: (k: string) => string, first: boolean): string {
  if (first) return t("ret.v1.today");
  // a Palestine date at noon UTC is the same calendar day everywhere it matters
  return new Date(`${date}T12:00:00Z`).toLocaleDateString(lang === "en" ? "en" : "ar", { weekday: "long", day: "numeric", month: "short", timeZone: "UTC" });
}

/**
 * The branch where the shopper hands the piece in: its name, its address
 * (or a clear «not added yet»), a map link when the branch has a location,
 * whether it is open now, and the opening hours of today and the next days
 * (a period under a planned closure is marked).
 */
export default function ReturnBranchCard({ branch, lang, t }: { branch: ReturnBranch; lang: Lang; t: (k: string) => string }) {
  const o = branch.opening;
  const status =
    o?.open_now === true && o.open_until
      ? { cls: "is-open", text: fmt(t("ret.v1.open_now"), { time: timeOf(o.open_until, lang) }) }
      : o?.open_now === false
        ? {
            cls: "is-closed",
            text: o.next_open_at ? fmt(t("ret.v1.closed_now"), { when: formatDateTime(o.next_open_at, lang) }) : t("ret.v1.closed_now_plain"),
          }
        : null;
  return (
    <section className="sr-card sr-branch" aria-labelledby="sr-branch-title" data-testid="return-branch">
      <h2 id="sr-branch-title" className="sr-card-title">{t("ret.v1.branch")}</h2>
      <p className="sr-branch-name" dir="auto">
        <strong>{branch.name}</strong>
      </p>
      <p className="sr-muted">{t("ret.v1.branch_only")}</p>
      <dl className="sr-facts">
        <div>
          <dt>{t("ret.v1.address")}</dt>
          <dd dir="auto" data-testid="return-branch-address">{branch.address ?? <span className="sr-muted">{t("ret.v1.no_address")}</span>}</dd>
        </div>
      </dl>
      {branch.map_url && (
        <a className="sr-link" href={branch.map_url} target="_blank" rel="noopener noreferrer">
          {t("ret.v1.map")}
        </a>
      )}
      {status && (
        <p className={`sr-open ${status.cls}`} data-testid="return-branch-open">
          {status.text}
        </p>
      )}
      {branch.hours_set === false ? (
        <p className="sr-muted">{t("ret.v1.no_hours")}</p>
      ) : branch.days && branch.days.length > 0 ? (
        <div className="sr-hours">
          <h3 className="sr-sub">{t("ret.v1.hours")}</h3>
          <ul className="sr-days" data-testid="return-branch-days">
            {branch.days.map((d, i) => (
              <li key={d.date} className={i === 0 ? "is-today" : undefined}>
                <span className="sr-day">{dayName(d.date, lang, t, i === 0)}</span>
                <span className="sr-periods" dir="ltr">
                  {d.periods.length === 0 ? (
                    <span className="sr-muted" dir="auto">{t("ret.v1.day_closed")}</span>
                  ) : (
                    d.periods.map((p) => (
                      <span key={`${p.open}-${p.close}`} className={p.closed ? "is-closed" : undefined}>
                        <span className="sr-time">
                          {p.open}–{p.close}
                        </span>
                        {p.closed && <small dir="auto">({t("ret.v1.period_closed")})</small>}
                      </span>
                    ))
                  )}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
