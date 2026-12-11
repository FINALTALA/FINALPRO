"use client";

import "@/lib/tryOnText";
import { FormEvent, useEffect, useState } from "react";
import { EmptyState } from "@/components/States";
import { ApiError, apiFetch } from "@/lib/api";
import { apiErrorMessage } from "@/lib/apiErrors";
import { fill } from "@/lib/tryOnText";
import { useAdminGate } from "@/lib/useAdminGate";
import { useLang, useT } from "@/lib/useLang";
import styles from "../approvals/approvals.module.css";

// «اعتماد تجربة الملابس للأدمن - VTON الجامعي» V1: the PLATFORM_ADMIN's
// per-colour decisions over the PUBLISHED trending look. The API decides
// eligibility (and re-checks it on every decision); this page only shows it.
// Nothing here generates a try-on or changes anything a shopper sees.

type Status = "PENDING" | "APPROVED" | "REJECTED" | "REVOKED";
interface ColorView {
  color_id: string;
  name_ar?: string;
  name_en?: string | null;
  hex?: string | null;
  primary_image_url?: string | null;
}
interface Candidate {
  offer_id: string;
  title_ar: string;
  title_en: string;
  store: { slug: string; name: string };
  category_template: string | null;
  category_codes: string[];
  eligible: boolean;
  reasons: string[];
  href: string;
  self_conflict: boolean;
  colors: (ColorView & {
    eligible: boolean;
    reasons: string[];
    live: { approval_id: string; status: Status } | null;
  })[];
}
interface ApprovalView {
  id: string;
  status: Status;
  offer: { offer_id: string; title_ar: string | null; title_en: string | null; store: { slug: string; name: string } | null };
  color: ColorView;
  reviewed_image_url: string;
  started_at: string;
  decided_at: string | null;
  decision_note: string | null;
  revoked_at: string | null;
  revoke_note: string | null;
  valid?: boolean;
  lapse_reasons?: string[];
  self_conflict?: boolean;
}
interface Overview {
  look: { published: boolean; section_enabled: boolean; revision: number | null; count: number };
  feature_enabled: boolean;
  candidates: Candidate[];
  approvals: ApprovalView[];
  history: ApprovalView[];
}

type Action = { kind: "reject" | "revoke"; id: string };

export default function AdminTryOnPage() {
  const gate = useAdminGate("ADMIN");
  const t = useT();
  const lang = useLang();
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [noteFor, setNoteFor] = useState<Action | null>(null);
  const [note, setNote] = useState("");
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (gate.status !== "ok") return;
    let cancelled = false;
    apiFetch<Overview>("/admin/try-on")
      .then((d) => {
        if (cancelled) return;
        setData(d);
        setError(null);
      })
      .catch((err) => {
        if (!cancelled) setError(err);
      });
    return () => {
      cancelled = true;
    };
  }, [gate.status, nonce]);
  const reload = () => setNonce((n) => n + 1);

  const errorText = (err: unknown) => {
    if (err instanceof ApiError) {
      const key = `to.error.${err.code}`;
      const own = t(key);
      if (own !== key) {
        const reasons = (err.details as { reason?: string }[])
          .map((d) => (d.reason ? t(`to.reason.${d.reason}`) : null))
          .filter(Boolean);
        return reasons.length ? `${own} ${reasons.join(" - ")}` : own;
      }
    }
    return apiErrorMessage(err, lang);
  };

  async function act(path: string, body?: unknown) {
    setBusy(true);
    setActionError(null);
    try {
      await apiFetch(path, { method: "POST", body });
      setNoteFor(null);
      setNote("");
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      reload();
      setBusy(false);
    }
  }

  function submitNote(e: FormEvent) {
    e.preventDefault();
    if (!noteFor) return;
    void act(`/admin/try-on/reviews/${noteFor.id}/${noteFor.kind}`, { note });
  }

  if (gate.status === "loading") {
    return (
      <div className="page-shell">
        <div className="skeleton" style={{ height: 160, width: "100%", maxWidth: 1100 }} />
      </div>
    );
  }
  if (gate.status === "forbidden") {
    return (
      <div className="page-shell">
        <EmptyState title={t("to.forbidden")} actionHref="/account" actionLabel={t("to.account")} />
      </div>
    );
  }

  const title = (ar: string | null, en: string | null) => (lang === "en" && en ? en : ar ?? "-");
  const colorName = (c: ColorView) => (lang === "en" && c.name_en ? c.name_en : c.name_ar ?? "-");
  const time = (iso: string | null) =>
    iso ? new Date(iso).toLocaleString(lang === "ar" ? "ar" : "en-GB", { dateStyle: "medium", timeStyle: "short" }) : "-";
  const reasons = (list: string[]) => list.map((r) => t(`to.reason.${r}`)).join(" - ");

  const thumb = (src: string | null | undefined, alt: string, size = 72) =>
    src ? (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={src}
        alt={alt}
        width={size}
        height={Math.round(size * 1.3)}
        style={{ objectFit: "cover", borderRadius: 8, background: "#f3efe9", flex: "none" }}
      />
    ) : (
      <span
        style={{
          width: size,
          height: Math.round(size * 1.3),
          borderRadius: 8,
          background: "#f3efe9",
          display: "inline-grid",
          placeItems: "center",
          fontSize: 12,
          flex: "none",
        }}
      >
        {t("to.no_photo")}
      </span>
    );

  const noteForm = (a: Action) =>
    noteFor?.id === a.id && noteFor.kind === a.kind ? (
      <form onSubmit={submitNote} style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "end", width: "100%" }}>
        <div className="field" style={{ flex: "1 1 260px", margin: 0 }}>
          <label htmlFor={`to-note-${a.id}`}>{t(a.kind === "reject" ? "to.note_reject" : "to.note_revoke")}</label>
          <input id={`to-note-${a.id}`} value={note} maxLength={1000} onChange={(e) => setNote(e.target.value)} />
        </div>
        <button type="submit" className="button" disabled={busy || note.trim().length < 3} data-testid="to-note-confirm">
          {t("to.confirm")}
        </button>
        <button type="button" className="button button-secondary" onClick={() => setNoteFor(null)}>
          {t("to.cancel")}
        </button>
      </form>
    ) : null;

  const decisionButtons = (a: { id: string; status: Status; valid?: boolean; self_conflict?: boolean }) => {
    if (a.self_conflict) return <span className={styles.rowSecondary}>{t("to.self_conflict")}</span>;
    if (a.status === "PENDING") {
      return (
        <>
          <button
            type="button"
            className="button"
            disabled={busy || a.valid === false}
            onClick={() => void act(`/admin/try-on/reviews/${a.id}/approve`)}
            data-testid="to-approve"
          >
            {t("to.approve")}
          </button>
          <button
            type="button"
            className="button button-secondary"
            disabled={busy}
            onClick={() => {
              setNote("");
              setNoteFor({ kind: "reject", id: a.id });
            }}
            data-testid="to-reject"
          >
            {t("to.reject")}
          </button>
          {noteForm({ kind: "reject", id: a.id })}
        </>
      );
    }
    if (a.status === "APPROVED") {
      return (
        <>
          <button
            type="button"
            className="button button-secondary"
            disabled={busy}
            onClick={() => {
              setNote("");
              setNoteFor({ kind: "revoke", id: a.id });
            }}
            data-testid="to-revoke"
          >
            {t("to.revoke")}
          </button>
          {noteForm({ kind: "revoke", id: a.id })}
        </>
      );
    }
    return null;
  };

  const liveById = new Map((data?.approvals ?? []).map((a) => [a.id, a]));

  return (
    <div className="page-shell">
      <div className="wide-shell" style={{ maxWidth: 1100 }}>
        <div className="top-bar">
          <h1 className="page-title" style={{ margin: 0 }}>
            {t("to.title")}
          </h1>
        </div>
        <p className={styles.lead}>{t("to.lead")}</p>

        {error !== null && (
          <div className={styles.unavailable}>
            <span>
              {t("to.load_failed")} {apiErrorMessage(error, lang)}
            </span>
            <button
              type="button"
              className="button"
              onClick={() => {
                setError(null);
                setData(null);
                reload();
              }}
            >
              {t("to.retry")}
            </button>
          </div>
        )}
        {data === null && error === null && (
          <div aria-busy="true">
            <div className="skeleton" style={{ height: 64, width: "100%", marginBottom: 8 }} />
            <div className="skeleton" style={{ height: 64, width: "100%" }} />
          </div>
        )}
        {actionError && (
          <div className={styles.unavailable} role="alert" data-testid="to-action-error">
            <span>{actionError}</span>
          </div>
        )}

        {data && (
          <>
            <div className={styles.panel} style={{ marginBottom: 16 }} data-testid="to-status">
              <p style={{ margin: 0 }}>
                {!data.look.published
                  ? t("to.look_none")
                  : !data.look.section_enabled
                    ? t("to.look_off")
                    : fill(t("to.look_live"), { n: data.look.revision ?? "-", count: data.look.count })}
              </p>
              <p className={styles.rowSecondary} style={{ margin: "6px 0 0" }}>
                {data.feature_enabled ? t("to.flag_on") : t("to.flag_off")}
              </p>
            </div>

            <h2 className={styles.panelTitle}>{t("to.candidates")}</h2>
            {data.candidates.length === 0 && <p className={styles.empty}>{t("to.candidates_empty")}</p>}
            {data.candidates.map((c) => (
              <section key={c.offer_id} className={styles.panel} style={{ marginBottom: 12 }} data-testid="to-candidate">
                <div className={styles.panelHead}>
                  <div>
                    <div className={styles.rowPrimary}>{title(c.title_ar, c.title_en)}</div>
                    <div className={styles.rowSecondary}>
                      {c.store.name} · {t("to.category")}: {[c.category_template, ...c.category_codes].filter(Boolean).join(" / ")}
                    </div>
                  </div>
                  <span className={styles.rowStatus} data-testid="to-candidate-state">
                    {c.eligible ? t("to.eligible") : t("to.not_eligible")}
                  </span>
                </div>
                {!c.eligible && (
                  <p className={styles.rowSecondary} data-testid="to-candidate-reasons">
                    {reasons(c.reasons)}
                  </p>
                )}
                {c.self_conflict && <p className={styles.rowSecondary}>{t("to.self_conflict")}</p>}
                <ul className={styles.list} style={{ listStyle: "none", padding: 0, margin: 0 }}>
                  {c.colors.map((col) => {
                    const live = col.live ? liveById.get(col.live.approval_id) : undefined;
                    return (
                      <li
                        key={col.color_id}
                        className={styles.row}
                        style={{ display: "flex", gap: 12, alignItems: "flex-start", flexWrap: "wrap" }}
                        data-testid="to-color"
                      >
                        {thumb(col.primary_image_url, colorName(col))}
                        <div className={styles.rowMain} style={{ flex: "1 1 220px" }}>
                          <div className={styles.rowPrimary}>
                            {col.hex && (
                              <span
                                aria-hidden="true"
                                style={{
                                  display: "inline-block",
                                  width: 12,
                                  height: 12,
                                  borderRadius: "50%",
                                  background: col.hex,
                                  marginInlineEnd: 6,
                                  verticalAlign: "middle",
                                }}
                              />
                            )}
                            {colorName(col)}
                          </div>
                          <div className={styles.rowSecondary}>
                            {col.live
                              ? t(`to.status.${col.live.status}`)
                              : col.eligible
                                ? t("to.eligible")
                                : reasons(col.reasons)}
                          </div>
                        </div>
                        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                          {!col.live && col.eligible && !c.self_conflict && (
                            <button
                              type="button"
                              className="button"
                              disabled={busy}
                              onClick={() =>
                                void act("/admin/try-on/reviews", {
                                  offer_id: c.offer_id,
                                  color_id: col.color_id,
                                  image_url: col.primary_image_url,
                                })
                              }
                              data-testid="to-start"
                            >
                              {t("to.start")}
                            </button>
                          )}
                          {live && decisionButtons(live)}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}

            <h2 className={styles.panelTitle} style={{ marginTop: 24 }}>
              {t("to.approvals")}
            </h2>
            {data.approvals.length === 0 && <p className={styles.empty}>{t("to.approvals_empty")}</p>}
            {data.approvals.length > 0 && (
              <ul className={`${styles.panel} ${styles.list}`} style={{ listStyle: "none", margin: 0 }}>
                {data.approvals.map((a) => (
                  <li
                    key={a.id}
                    className={styles.row}
                    style={{ display: "flex", gap: 12, alignItems: "flex-start", flexWrap: "wrap" }}
                    data-testid="to-approval"
                  >
                    {thumb(a.reviewed_image_url, t("to.reviewed_photo"), 56)}
                    <div className={styles.rowMain} style={{ flex: "1 1 240px" }}>
                      <div className={styles.rowPrimary}>
                        {title(a.offer.title_ar, a.offer.title_en)} · {colorName(a.color)}
                      </div>
                      <div className={styles.rowSecondary}>
                        {a.offer.store?.name ?? "-"} · {fill(t("to.started"), { time: time(a.started_at) })}
                        {a.decided_at ? ` · ${fill(t("to.decided"), { time: time(a.decided_at) })}` : ""}
                      </div>
                      <div className={styles.rowSecondary} data-testid="to-approval-validity">
                        {a.valid ? t("to.valid") : `${t("to.lapsed")}: ${reasons(a.lapse_reasons ?? [])}`}
                      </div>
                    </div>
                    <span className={styles.rowStatus} data-testid="to-approval-status">
                      {t(`to.status.${a.status}`)}
                    </span>
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", width: "100%" }}>
                      {decisionButtons(a)}
                    </div>
                  </li>
                ))}
              </ul>
            )}

            <h2 className={styles.panelTitle} style={{ marginTop: 24 }}>
              {t("to.history")}
            </h2>
            {data.history.length === 0 && <p className={styles.empty}>{t("to.history_empty")}</p>}
            {data.history.length > 0 && (
              <ul className={`${styles.panel} ${styles.list}`} style={{ listStyle: "none", margin: 0 }}>
                {data.history.map((a) => (
                  <li key={a.id} className={styles.row} data-testid="to-history">
                    <div className={styles.rowMain}>
                      <div className={styles.rowPrimary}>
                        {title(a.offer.title_ar, a.offer.title_en)} · {colorName(a.color)}
                      </div>
                      <div className={styles.rowSecondary}>
                        {a.status === "REVOKED"
                          ? `${fill(t("to.revoked"), { time: time(a.revoked_at) })} - ${a.revoke_note ?? ""}`
                          : `${fill(t("to.decided"), { time: time(a.decided_at) })} - ${a.decision_note ?? ""}`}
                      </div>
                    </div>
                    <span className={styles.rowStatus}>{t(`to.status.${a.status}`)}</span>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </div>
  );
}
