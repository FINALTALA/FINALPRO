"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { REACTIONS, myReaction, setReaction, type MediaKind, type ReactionEmoji } from "@/lib/storeMedia";
import { useSessionToken } from "@/lib/useSession";
import { useT } from "@/lib/useLang";
import "@/lib/storeMediaText";
import "./storeStories.css";

/**
 * ❤️ ✨ 🔥 😍 - one per shopper per reel / story (another one replaces hers,
 * the same one again removes it). She sees only her own choice; a visitor is
 * invited to sign in (she only watches).
 */
export default function ReactionBar({ kind, id, signInNext, tone = "light" }: { kind: MediaKind; id: string; signInNext: string; tone?: "light" | "dark" }) {
  const t = useT();
  const token = useSessionToken();
  const [mine, setMine] = useState<{ id: string; emoji: ReactionEmoji | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  useEffect(() => {
    if (!token) return;
    let live = true;
    myReaction(kind, id)
      .then((emoji) => live && setMine({ id, emoji }))
      .catch(() => live && setMine({ id, emoji: null }));
    return () => {
      live = false;
    };
  }, [kind, id, token]);

  if (!token) {
    return (
      <p className={`sst-react-guest is-${tone}`}>
        <Link href={`/login?next=${encodeURIComponent(signInNext)}`}>{t("rx.sign_in")}</Link>
      </p>
    );
  }
  const current = mine?.id === id ? mine.emoji : null;

  async function choose(emoji: ReactionEmoji) {
    const next = current === emoji ? null : emoji;
    setBusy(true);
    setError(false);
    const before = current;
    setMine({ id, emoji: next });
    try {
      await setReaction(kind, id, next);
    } catch {
      setMine({ id, emoji: before });
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={`sst-react is-${tone}`} role="group" aria-label={t("rx.label")} data-testid={`${kind}-reactions`}>
      {REACTIONS.map((r) => (
        <button
          key={r.emoji}
          type="button"
          className={`sst-react-btn${current === r.emoji ? " is-on" : ""}`}
          aria-pressed={current === r.emoji}
          aria-label={t(`rx.${r.emoji}`)}
          title={t(`rx.${r.emoji}`)}
          disabled={busy}
          onClick={() => void choose(r.emoji)}
        >
          <span aria-hidden="true">{r.glyph}</span>
        </button>
      ))}
      {error && <span className="sst-react-err" role="alert">{t("rx.err")}</span>}
    </div>
  );
}
