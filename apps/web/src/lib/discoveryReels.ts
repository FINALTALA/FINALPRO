"use client";

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { fetchDiscoveryReels, type DiscoveryReel } from "./storeMedia";

/**
 * «ريلز المتجر» in the home discovery (2026-11-26): the reels matching the
 * section's current filters, fetched once per query (null = none for it).
 * `token` re-reads «أتابعه» after signing in / out.
 */
export function useDiscoveryReels(query: string | null, token: string | null): DiscoveryReel[] {
  const [byQuery, setByQuery] = useState<Record<string, DiscoveryReel[]>>({});
  const cacheKey = query === null ? null : `${query}|${query.includes("following") ? (token ?? "") : ""}`;
  useEffect(() => {
    if (cacheKey === null || query === null || byQuery[cacheKey]) return;
    let live = true;
    fetchDiscoveryReels(query)
      .then((r) => live && setByQuery((m) => ({ ...m, [cacheKey]: r.items })))
      .catch(() => live && setByQuery((m) => ({ ...m, [cacheKey]: [] })));
    return () => {
      live = false;
    };
  }, [cacheKey, query, byQuery]);
  return cacheKey === null ? [] : (byQuery[cacheKey] ?? []);
}

interface Deck {
  key: string;
  /** The reels she actually watched, in order. */
  history: string[];
  pos: number;
  /** Not drawn yet in this round. */
  bag: string[];
}

/**
 * The panel's order - no algorithm, nothing kept: it starts on the newest
 * matching reel; «down» goes forward through what she already watched, else
 * draws another one at random without repeating until the whole set has
 * passed (then a new round); «up» goes back through what she watched. A new
 * filter (another set) starts over. Lives only in this page's memory.
 * «الحفظ وأحببته»: `startId` (the home's ?reel=) - when that reel is in this
 * set, the deck STARTS on it instead of the newest; nothing else changes
 * (not in the set -> the usual start, nothing said about it).
 */
export function useReelDeck(reels: DiscoveryReel[], startId: string | null = null) {
  const key = reels.map((r) => r.id).join(",");
  const [deck, setDeck] = useState<Deck | null>(null);
  const first = startId && reels.some((r) => r.id === startId) ? startId : (reels[0]?.id ?? null);
  const fresh = useCallback(
    (): Deck => ({ key, history: first ? [first] : [], pos: 0, bag: reels.map((r) => r.id).filter((id) => id !== first) }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key, first],
  );
  const active = deck && deck.key === key ? deck : null;
  const currentId = active ? active.history[active.pos] : first;
  const current = reels.find((r) => r.id === currentId) ?? reels[0] ?? null;

  const next = useCallback(() => {
    setDeck((d0) => {
      const d = d0 && d0.key === key ? d0 : fresh();
      if (d.pos < d.history.length - 1) return { ...d, pos: d.pos + 1 };
      const here = d.history[d.pos];
      let bag = d.bag.length ? d.bag : reels.map((r) => r.id).filter((id) => id !== here);
      if (bag.length === 0) return d;
      const pick = bag[Math.floor(Math.random() * bag.length)];
      bag = bag.filter((id) => id !== pick);
      return { ...d, history: [...d.history, pick], pos: d.history.length, bag };
    });
  }, [key, reels, fresh]);

  const prev = useCallback(() => {
    setDeck((d0) => {
      const d = d0 && d0.key === key ? d0 : fresh();
      return d.pos > 0 ? { ...d, pos: d.pos - 1 } : d;
    });
  }, [key, fresh]);

  /** «شاهديه بالريل»: that reel now, recorded as watched (up comes back from it). */
  const show = useCallback(
    (id: string) => {
      setDeck((d0) => {
        const d = d0 && d0.key === key ? d0 : fresh();
        if (d.history[d.pos] === id) return d;
        const history = [...d.history.slice(0, d.pos + 1), id];
        return { ...d, history, pos: history.length - 1, bag: d.bag.filter((x) => x !== id) };
      });
    },
    [key, fresh],
  );

  return { current, next, prev, show, canPrev: (active?.pos ?? 0) > 0, canNext: reels.length > 1 };
}

/** ≥ 1280px: the reel beside exactly three product columns (smaller: the reel above). */
const WIDE_QUERY = "(min-width: 1280px)";
const subscribeWide = (onChange: () => void) => {
  const m = window.matchMedia(WIDE_QUERY);
  m.addEventListener("change", onChange);
  return () => m.removeEventListener("change", onChange);
};
export function useWideDiscovery(): boolean {
  return useSyncExternalStore(subscribeWide, () => window.matchMedia(WIDE_QUERY).matches, () => false);
}
