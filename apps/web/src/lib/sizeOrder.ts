// The one order of a product's sizes wherever a card lists them - explicit,
// never alphabetical and never "the order the offers came in":
//   1. numbers (36, 38, 40...) by value;
//   2. ages, months before years, from the youngest;
//   3. letters (XS, S, M, L, XL, 2XL...);
//   4. One Size; then any other label, in the order it came.
// Works on the labels, because a card carries labels only (no codes).

const LETTERS = ["XXXS", "XXS", "XS", "S", "M", "L", "XL", "2XL", "3XL", "4XL", "5XL"];
const LETTER_ALIASES: Record<string, string> = { XXL: "2XL", XXXL: "3XL", XXXXL: "4XL", XXXXXL: "5XL" };

type Rank = [group: number, from: number, to: number];

function rankOf(label: string): Rank {
  const text = label.trim();
  if (/^\d+(\.\d+)?$/.test(text)) return [1, Number(text), 0];
  const age = /^(\d+)(?:\s*[–-]\s*(\d+))?\s*(\D+)$/.exec(text);
  if (age) {
    const months = /شهر|أشهر|month/i.test(age[3]);
    if (months || /سنة|سنوات|year/i.test(age[3])) {
      const unit = months ? 1 : 12;
      return [2, Number(age[1]) * unit, Number(age[2] ?? age[1]) * unit];
    }
  }
  const letters = text.toUpperCase();
  const at = LETTERS.indexOf(LETTER_ALIASES[letters] ?? letters);
  if (at >= 0) return [3, at, 0];
  if (/^one size$/i.test(text) || text === "مقاس واحد") return [4, 0, 0];
  return [5, 0, 0];
}

/** An age («2–3 سنوات», «6–9 أشهر»): a kids' size. */
export function isAgeLabel(label: string): boolean {
  return rankOf(label)[0] === 2;
}

export function sortSizeLabels(labels: readonly string[]): string[] {
  return labels
    .map((label) => ({ label, rank: rankOf(label) }))
    // Array.sort is stable: equal ranks keep the order they came in
    .sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.rank[2] - b.rank[2])
    .map((x) => x.label);
}
