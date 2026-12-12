"""Phase 6 stage A — GLAMI-EM: clean, derive, group. No images yet.
Input : raw/glami-em/items_train.csv, work/image-index.csv, the 8 downloaded shards (EXPECTED-sha256.txt)
Output: work/stage-a-items.parquet (one row per kept listing), work/stage-a-labels.parquet, work/stage-a-report.json
Rules (DATACARD): listings are NOT collapsed here (stage B: same text key AND same image); labels need >=2 distinct listings in the downloaded shards;
via_type derived from title words (13 languages), label majority >=60%; audience from GLAMI department (1 women, 11 men,
42 kids), must be allowed for the type; brand = word n-gram shared by >=60% of the label's listings; model codes from titles;
model group (split unit) = labels joined by a shared rare code (<=20 labels).
"""
import json, re, sys, collections
import pandas as pd
sys.path.insert(0, r"C:\fpwt\VIA-data\tools\via-lab-py\catalog")
from common import UnionFind, VIA_TYPES  # reused lab helpers (read-only import)

D = sys.argv[1]
SHARDS = [int(l.split()[0][6:11]) for l in open(D + "/raw/glami-em/images/EXPECTED-sha256.txt")]

# ---- type stems: ordered, specific before generic; matched as word prefixes (lower case)
STEMS = [
 ("HEEL", "lodičk štikl augstpapēž magassarkú high-heel"),
 ("SNEAKER", "sneaker сникърс snīker sportcip tenisic tenisk teniš teniszcip αθλητικ маратонк superge кецове kedai kedas sportbač tenisen běžeck bežeck futócip skriešanas trčanj бягане tekašk plátěnk plátenk"),
 ("BOOT", "čizm cizm zābak боти ботуш bakancs bokacsizm škornj polokozač kozač sněhul snehul апрески csizm gležnjar gležnjač stivali scarponc polacchin μπότ μποτάκ ghete botine trapper kotníkov členkov trekingov pārgājienu туристически turistick planinarsk πεζοπορ turistini holínk gumák gumicsizm puszābak aulinuk čižm"),
 ("SANDAL", "sandal сандал szandál σανδάλ basut sandál"),
 ("SLIPPER", "чехл natikač šľapk nazouvák papucs iešļūcen ciabatt şlapi παντόφλ žabk джапанк japank japonk infradito šlepet пантоф pantofle papuče čības papuci"),
 ("FLAT_SHOE", "balerin балерин ballerin balerīn mokas мокасин loafer лоуфър mokaszin mokasīn polobotk poltopánk félcip espadril еспадрил"),
 ("BACKPACK", "ruksak batoh раниц σακίδ nahrbtnik mugursom zaino hátizsák kuprin rucsac backpack"),
 ("WAIST_BAG", "ľadvink ledvink"),
 ("TRAVEL_BAG", "kovček kufr kofer valiz valigia βαλίτσ bőrönd"),
 ("WALLET", "portofel πορτοφόλ peňaženk novčanik peněženk portafoglio somiņ piniginė портмоне pénztárc denarnic rahakot wallet"),
 ("HANDBAG", "kabelk rankin τσάντ torb чант geant táska kézitásk válltásk taška poset brašna borsa borsett τσαντάκ чантичк"),
 ("SUNGLASSES", "brýle naočal sunčan слънчеви очила ochelari okuliare očala γυαλιά occhiali akiniai saulesbrill napszemüveg sunglasses"),
 ("HAT_CAP", "kšiltovk šiltovk šilterica козирк cepure kepur sapka șapc čiapk čepice капел καπέλο σκούφ berretto cappellin căciul klobúk šešir шапка kapa"),
 ("WATCH", "hodink orologio ρολόι"),
 ("BELT", "колан remen pásek opasok curea diržas ζώνη cintura"),
 ("EARRINGS", "naušnic náušnic uhani обиц cercei fülbevaló"),
 ("NECKLACE", "náhrdelník ogrlic колие κολιέ colier nyaklánc"),
 ("RING", "prsten prsteň gyűrű пръстен"),
 ("BRACELET", "náramok náramek narukvic гривна brățar karkötő"),
 ("SCARF_SHAWL", "šál šal шал sciarp"),
 ("GLOVES", "rukavic ръкавиц mănuș kesztyű"),
 ("SOCKS", "ponožk чорап zokni șosete"),
 ("DRESS", "šaty rochie рокля φόρεμα haljin obleka ruha suknel kleita dress"),
 ("SKIRT", "sukň sukn fust szoknya φούστ"),
 ("TSHIRT", "tričk тениск majica tricou póló t-shirt"),
 ("SHIRT", "košeľ košil риза cămaș ing"),
 ("TOP", "blúzk blůzk blouse μπλούζα bluz"),
 ("HOODIE", "hoodie"),
 ("SWEATSHIRT", "mikin суичър dukseric sweatshirt pulóver hanorac"),
 ("SWEATER", "sveter svetr pulover пуловер sweater"),
 ("CARDIGAN", "kardigan cardigan жилетк"),
 ("JACKET", "bunda яке jakna jacket kabát geacă"),
 ("BLAZER", "sako blazer"),
 ("COAT", "palton палто kabát παλτό"),
 ("GILET", "vesta елек"),
 ("SWEATPANTS", "tepláky teplák anzug"),
 ("TROUSERS", "nohavic kalhot hlač панталон pantaloni nadrág trousers παντελόν"),
 ("SHORTS", "kraťas šortk шорти shorts rövidnadrág"),
 ("BRIEFS", "slipy slipov briefs"),
 ("BRA", "podprsenk сутиен sutien melltartó"),
 ("SWIMSUIT", "plavk бански costum_de_baie μαγιό fürdőruha"),
 ("FLAT_SHOE", "obuv обувки oбувки cipele čevlj pantofi scarpe boty topánky apavi kurpes încălț παπούτσ cipő batai"),
]
# CX-6-7: a multi-word entry (written with "_") is matched as one PHRASE of whole words, never split into stems; a stem of
# 3 letters or fewer must equal the whole word (no prefix match); every other stem is a word prefix.
STEM_LIST, PHRASES = [], []
for code, words in STEMS:
    assert code in VIA_TYPES, code
    for w in words.split():
        if "_" in w: PHRASES.append((w.split("_"), code))
        else: STEM_LIST.append((w, code))
STEM_LIST.sort(key=lambda x: -len(x[0]))          # longest prefix wins inside one word
WORD = re.compile(r"[^\W\d_][^\W_]*(?:-[^\W\d_]+)?", re.UNICODE)

# words a stem would catch that are NOT that type (from the stem audit b10a): shoe-care items, sleeve/robe words
NOT_TYPE = ("cipőfűz", "cipőápol", "cipősamp", "cipővias", "cipőmeleg", "cipőtág", "cipőtiszt", "cipőkan", "shortsleeve", "dressing")

def item_type(title: str):
    ws = WORD.findall(str(title).lower())
    for i, w in enumerate(ws):                    # first word (or phrase start) that names a type
        if w.startswith(NOT_TYPE): continue
        for parts, code in PHRASES:
            if ws[i:i + len(parts)] == parts: return code
        for stem, code in STEM_LIST:
            if (w == stem) if len(stem) <= 3 else w.startswith(stem):
                return code
    return None

# derivation cases (CX-6-7 regressions + positives); the build stops if any fails
CASES = [("Портмоне Desigual DEJAVU FIONA", "WALLET"), ("Pinko breloc de piele", None), ("Costum de baie Roxy", "SWIMSUIT"),
         ("Desigual Dress", "DRESS"), ("Kabelka Desigual", "HANDBAG"), ("Sandale de plaja", "SANDAL"), ("Ing Tommy", "SHIRT"),
         ("Ingrid sapka", "HAT_CAP"), ("Cipőfűző Adidas", None)]
for t, want in CASES:
    assert item_type(t) == want, (t, item_type(t), want)

CODE = re.compile(r"\b(?=[A-Z0-9./-]*\d[A-Z0-9./-]*\d[A-Z0-9./-]*\d)[A-Z0-9][A-Z0-9./-]{4,}[A-Z0-9]\b")
def codes(title: str):
    return sorted({c for c in CODE.findall(str(title).upper()) if not re.fullmatch(r"\d{1,4}([.,]\d+)?", c)})

DEPT_AUD = {"1": "WOMEN", "11": "MEN", "42": "KIDS"}
def audience(dep: str):
    ids = re.findall(r"\d+", str(dep))
    a = {DEPT_AUD[i] for i in ids if i in DEPT_AUD}
    return a.pop() if len(a) == 1 else None

rep = collections.OrderedDict()
it = pd.read_csv(D + "/raw/glami-em/items_train.csv",
                 usecols=["itemId", "price", "colorTagIdsString", "departmentIds", "title", "geo", "label"])
ix = pd.read_csv(D + "/work/image-index.csv")
it = it.merge(ix, on="itemId")
it = it[it.shard.isin(SHARDS)].copy()
rep["items_in_downloaded_shards"] = len(it)
it["title"] = it.title.fillna("").astype(str).str.strip()   # CX-6-4: a missing title becomes "", never "nan"
it = it[it.title != ""].copy()
# listing key = country + lower-case title + price. NOT collapsed here: stage B collapses only rows that also have the
# byte-identical image (key + sha256), so two different records are never merged on text alone (CX-6-4)
it["listing"] = it.geo + "|" + it.title.str.lower() + "|" + it.price.astype(str)
n = it.groupby("label").listing.transform("nunique")
it = it[n >= 2].copy()
rep["labels_with_2plus_distinct_listings"] = int(it.label.nunique()); rep["items_after"] = len(it)

it["item_type"] = it.title.map(item_type)
it["item_aud"] = it.departmentIds.map(audience)
it["codes"] = it.title.map(codes)

lab_rows, drop = [], collections.Counter()
for L, g in it.groupby("label"):
    tt = g.item_type.dropna()
    if tt.empty: drop["no_type_word"] += 1; continue
    top, cnt = collections.Counter(tt).most_common(1)[0]
    if cnt / len(tt) < 0.6: drop["type_disagreement"] += 1; continue
    aa = g.item_aud.dropna()
    if aa.empty: drop["no_audience"] += 1; continue
    aud, ac = collections.Counter(aa).most_common(1)[0]
    if ac / len(aa) < 0.6: drop["audience_disagreement"] += 1; continue
    if aud not in VIA_TYPES[top]["audiences"]: drop["audience_not_allowed_for_type"] += 1; continue
    # brand: an n-gram (1-3 words, original case) present in >=60% of listings, preferring coverage then length
    grams = collections.Counter()
    for t in g.title:
        ws = t.split(); seen = set()
        for k in (1, 2, 3):
            for i in range(len(ws) - k + 1):
                gr = " ".join(ws[i:i + k])
                if any(ch.isupper() for ch in gr[:1]) and not item_type(gr) and not CODE.search(gr.upper()) and len(gr) > 1:
                    seen.add(gr)
        grams.update(seen)
    need = 0.6 * len(g)
    cand = [(c, gr) for gr, c in grams.items() if c >= need]
    allc = collections.Counter(c for cs in g.codes for c in cs)
    lab_rows.append(dict(label=int(L), via_type=top, audience=aud, brand_cand=cand,
                         type_coverage=round(len(tt) / len(g), 3), aud_coverage=round(len(aa) / len(g), 3),
                         model_code=allc.most_common(1)[0][0] if allc else None,
                         codes=sorted(allc), n_listings=len(g), n_geo=g.geo.nunique()))
labs = pd.DataFrame(lab_rows)
# brand (CX-6-4): among the n-grams covering the most listings, prefer the one that recurs in the most OTHER labels (a brand
# names many products; "Nanushka" beats "Nanushka CEDRIC"), then the shorter one
gram_labels = collections.Counter(gr for cand in labs.brand_cand for _, gr in cand)
def pick(cand):
    if not cand: return None
    best = max(c for c, _ in cand)
    return max((gram_labels[gr], -len(gr), gr) for c, gr in cand if c == best)[2]
labs["brand"] = labs.brand_cand.map(pick); labs = labs.drop(columns="brand_cand")
rep["type_coverage_mean"] = float(labs.type_coverage.mean().round(3)); rep["audience_coverage_mean"] = float(labs.aud_coverage.mean().round(3))
rep["labels_dropped"] = dict(drop); rep["labels_kept"] = len(labs)
rep["labels_without_brand"] = int(labs.brand.isna().sum())

# model groups (CX-6-3): labels sharing a rare NORMALISED code (separators removed) form one split unit, but only when the
# two labels are compatible: same type group, same audience, and the same brand (or one brand unknown)
def ncode(c): return re.sub(r"[-./ ]", "", c)
info = labs.set_index("label")[["via_type", "audience", "brand"]].astype(object).where(lambda x: x.notna(), None).to_dict("index")
def compatible(a, b):
    x, y = info[a], info[b]
    if VIA_TYPES[x["via_type"]]["group"] != VIA_TYPES[y["via_type"]]["group"] or x["audience"] != y["audience"]: return False
    return not x["brand"] or not y["brand"] or x["brand"].lower() == y["brand"].lower()
code_labels = collections.defaultdict(set)
for r in labs.itertuples():
    for c in r.codes: code_labels[ncode(c)].add(r.label)
uf = UnionFind()
for L in labs.label: uf.find(L)
rare, refused, common = 0, 0, 0
for c, ls in code_labels.items():
    if len(ls) > 20: common += 1; continue
    if len(ls) < 2: continue
    rare += 1; ls = sorted(ls)
    for i in range(len(ls)):
        for j in range(i + 1, len(ls)):
            if compatible(ls[i], ls[j]): uf.union(ls[i], ls[j])
            else: refused += 1
rep["code_pairs_refused_incompatible"] = refused; rep["codes_too_common_ignored"] = common
# CX-6-3: pairwise checks are not transitive (an unknown brand can bridge two known brands). Check every joined component as a
# whole: one type group, one audience, at most one known brand. A component that fails is split back into single labels and
# recorded (stage B's same-model audit then keeps those labels apart across splits).
comp = collections.defaultdict(list)
for L in labs.label: comp[uf.find(L)].append(L)
broken = []
for root, ls in comp.items():
    if len(ls) < 2: continue
    tg = {VIA_TYPES[info[x]["via_type"]]["group"] for x in ls}; au = {info[x]["audience"] for x in ls}
    br = {info[x]["brand"].lower() for x in ls if info[x]["brand"]}
    if len(tg) > 1 or len(au) > 1 or len(br) > 1:
        broken.append(dict(labels=ls, type_groups=sorted(tg), audiences=sorted(au), brands=sorted(br)))
singles = {x for b in broken for x in b["labels"]}
rep["components_split_for_conflict"] = len(broken)
json.dump(broken, open(D + "/work/stage-a-broken-components.json", "w", encoding="utf-8"), ensure_ascii=False, indent=0)
labs["model_group"] = labs.label.map(lambda L: f"g{L}" if L in singles else f"g{uf.find(L)}")
rep["codes_used_for_grouping"] = rare
rep["model_groups"] = int(labs.model_group.nunique())
rep["labels_per_group"] = labs.groupby("model_group").size().value_counts().sort_index().head(10).to_dict()
rep["via_type_top"] = labs.via_type.value_counts().head(25).to_dict()
rep["audience"] = labs.audience.value_counts().to_dict()

items = it[it.label.isin(labs.label)][["itemId", "label", "geo", "title", "price", "listing", "colorTagIdsString", "departmentIds",
                                         "shard", "rg", "row", "item_type", "item_aud", "codes"]].copy()
items["codes"] = items.codes.map(lambda c: "|".join(c))
items.to_parquet(D + "/work/stage-a-items.parquet", index=False)
labs.assign(codes=labs.codes.map(lambda c: "|".join(c))).to_parquet(D + "/work/stage-a-labels.parquet", index=False)
rep["items_kept"] = len(items)
json.dump(rep, open(D + "/work/stage-a-report.json", "w", encoding="utf-8"), ensure_ascii=False, indent=1, default=str)
print(json.dumps(rep, ensure_ascii=False, indent=1, default=str))
