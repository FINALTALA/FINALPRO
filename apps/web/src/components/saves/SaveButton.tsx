"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { BookmarkIcon } from "@/components/Icons";
import { loginHref } from "@/lib/loginRedirect";
import { offerSaveState, reelSaveState, setOfferSaved, setReelSaved } from "@/lib/saves";
import { useSessionToken } from "@/lib/useSession";
import { useT } from "@/lib/useLang";
import "./saves.css";

/**
 * «الحفظ وأحببته»: 🔖 «حفظ» / «محفوظ» - a store product (its product page)
 * or a reel (the reel viewer). Private to the shopper. A visitor goes to sign
 * in and comes back to `signInNext` (the same product / the same reel).
 * `variant`: "page" = the product page's round button; "reel" = a pill in
 * the reel viewer's action row.
 */
export default function SaveButton({
  kind,
  id,
  signInNext,
  variant = "page",
}: {
  kind: "offer" | "reel";
  id: string;
  signInNext: string;
  variant?: "page" | "reel";
}) {
  const t = useT();
  const token = useSessionToken();
  const [state, setState] = useState<{ id: string; saved: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  useEffect(() => {
    if (!token) return;
    let live = true;
    (kind === "offer" ? offerSaveState(id).then((r) => r.saved) : reelSaveState(id))
      .then((saved) => live && setState({ id, saved }))
      .catch(() => live && setState({ id, saved: false }));
    return () => {
      live = false;
    };
  }, [kind, id, token]);

  const className = `save-btn is-${variant}`;
  if (!token) {
    return (
      <Link href={loginHref(signInNext)} className={className} aria-label={t("save.sign_in")} title={t("save.sign_in")} data-testid={`${kind}-save`}>
        <BookmarkIcon />
        {variant === "reel" && <span>{t("save.save")}</span>}
      </Link>
    );
  }
  const saved = state?.id === id ? state.saved : false;
  const ready = state?.id === id;

  async function toggle() {
    const next = !saved;
    setBusy(true);
    setError(false);
    setState({ id, saved: next });
    try {
      if (kind === "offer") await setOfferSaved(id, next);
      else await setReelSaved(id, next);
    } catch {
      setState({ id, saved: !next });
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="save-wrap">
      <button
        type="button"
        className={`${className}${saved ? " is-saved" : ""}`}
        aria-pressed={saved}
        aria-label={saved ? t("save.remove_aria") : t("save.add_aria")}
        title={saved ? t("save.saved") : t("save.save")}
        disabled={busy || !ready}
        onClick={() => void toggle()}
        data-testid={`${kind}-save`}
      >
        <BookmarkIcon />
        {variant === "reel" && <span>{saved ? t("save.saved") : t("save.save")}</span>}
      </button>
      {error && <span className="save-err" role="alert">{t("save.err")}</span>}
    </span>
  );
}
