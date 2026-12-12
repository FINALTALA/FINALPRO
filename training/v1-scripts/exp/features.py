"""Engine-side knowledge and normalisation. Uses ONLY VIA's own taxonomy (types, aliases, colours)
and generic rules — never the simulator's vocabularies or the truth."""
import json, re, unicodedata
from rapidfuzz import fuzz

LAB = r"C:\fpwt\VIA-data\lab"
TYPES = {t["code"]: t for t in json.load(open(LAB + r"\catalog\via-types.json", encoding="utf-8"))}
COLORS = json.load(open(LAB + r"\catalog\via-colors.json", encoding="utf-8"))

AR_DIAC = re.compile(r"[\u064B-\u0652\u0670\u0640]")
def norm_ar(s: str) -> str:
    s = AR_DIAC.sub("", s)
    return (s.replace("أ", "ا").replace("إ", "ا").replace("آ", "ا").replace("ة", "ه").replace("ى", "ي")
             .replace("ؤ", "و").replace("ئ", "ي"))

def norm(s) -> str:
    s = unicodedata.normalize("NFKC", str(s or "")).lower()
    s = norm_ar(s)
    return re.sub(r"[^\w]+", " ", s, flags=re.UNICODE).strip()

def tokens(s): return [t for t in norm(s).split() if t]

# ---- colour families from VIA taxonomy (+ a few generic English shade words) ----
COLOR_WORDS = {}
for c in COLORS:
    for w in (c["nameEn"], c["nameAr"]):
        if w: COLOR_WORDS[norm(w)] = c["code"]
GENERIC_SHADES = {"navy": "BLUE", "gray": "GREY", "charcoal": "GREY", "ivory": "WHITE", "cream": "BEIGE", "tan": "BROWN",
                  "camel": "BROWN", "khaki": "BEIGE", "burgundy": "RED", "wine": "RED", "crimson": "RED", "noir": "BLACK",
                  "cognac": "BROWN", "chocolate": "BROWN", "rose": "PINK", "blush": "PINK", "nude": "BEIGE", "sand": "BEIGE",
                  "stone": "BEIGE", "olive": "GREEN", "turquoise": "BLUE", "multicolor": "MULTI", "multicoloured": "MULTI"}
for k, v in GENERIC_SHADES.items():
    if any(c["code"] == v for c in COLORS): COLOR_WORDS.setdefault(k, v)

def color_family(*texts):
    for t in texts:
        toks = tokens(t)
        for n in (2, 1):
            for i in range(len(toks) - n + 1):
                k = " ".join(toks[i:i + n])
                if k in COLOR_WORDS: return COLOR_WORDS[k]
    return None

# ---- type words (VIA names + aliases, both languages) ----
TYPE_WORDS = {}
for code, t in TYPES.items():
    for w in [t["nameEn"], t["nameAr"], *t["nameEn"].split(" / "), *t["nameAr"].split(" / "), *(t["aliases"] or [])]:
        if w and len(norm(w)) >= 3: TYPE_WORDS.setdefault(norm(w), code)
def type_from_text(*texts):
    for t in texts:
        nt = " " + norm(t) + " "
        for w, code in sorted(TYPE_WORDS.items(), key=lambda kv: -len(kv[0])):
            if f" {w} " in nt: return code
    return None

def type_text(code):  # bilingual words for a type (for canonical text)
    t = TYPES.get(code) or {}
    return " ".join([t.get("nameEn", ""), t.get("nameAr", ""), *(t.get("aliases") or [])])

# ---- sizes: normalise to (system, value); shoe systems converted to an EU estimate ----
def norm_size(s):
    s = str(s or "").strip()
    if not s: return None
    m = re.search(r"(\d{1,2}(?:[.,]5)?)", s)
    up = s.upper()
    if m:
        n = float(m.group(1).replace(",", "."))
        if "EU" in up: return ("EU", round(n))
        if "UK" in up: return ("EU", round(n + 33.5))
        if "US" in up: return ("EU", round(n + 31))
        return ("NUM", n)
    letters = re.sub(r"[^A-Z]", "", up)
    return ("ALPHA", letters) if letters else None

def size_match(a, b):
    na, nb = norm_size(a), norm_size(b)
    if not na or not nb: return -1.0
    if na == nb: return 1.0
    if na[0] == nb[0] == "EU" and abs(na[1] - nb[1]) <= 1: return 0.5
    return 0.0

def brand_norm(b): return re.sub(r"\b(official|amazon brand|brand)\b", " ", norm(b)).replace(" ", "")

def brand_sim(a, b):
    if not a or not b: return -1.0
    na, nb = brand_norm(a), brand_norm(b)
    if not na or not nb: return -1.0
    return fuzz.ratio(na, nb) / 100.0

def gtin_valid(g):
    g = str(g or "")
    if not re.fullmatch(r"\d{8}|\d{12,14}", g): return False
    # GS1: weights 3,1,3,... starting from the digit next to the check digit (right to left)
    d = [int(x) for x in g]; chk = d.pop(); s = sum(x * (1 if i % 2 else 3) for i, x in enumerate(reversed(d)))
    return (10 - s % 10) % 10 == chk

assert gtin_valid("4006381333931") and gtin_valid("73513537") and not gtin_valid("4006381333932"), "GTIN checksum self-test"
