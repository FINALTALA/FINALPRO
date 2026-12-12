"""Reference + visible-id checks shared by the gate (b13_stage_d.py) and its negative tests (b13b_negative_tests.py).
Every error starts with a fixed rule id in brackets, so each negative test asserts ITS rule (R4, CX-6-12).
Contract checked (what b12 builds):
- R-IMG-TYPE   offer `images` and each catalogue-images value are JSON lists of non-empty strings (R4, CX-6-13)
- R-IMG-EMPTY  every offer has a non-empty images list
- R-IMG-DUP    no image is listed twice in one offer
- R-IMG-MAIN   images[0] is a `main` manifest row of the offer's own record
- R-IMG-EXTRA  any further image is a `size_chart_synthetic` row
- R-MAIN-UNUSED / R-MAIN-MULTI    every main row is the images[0] of exactly one offer
- R-CHART-UNUSED / R-CHART-MULTI  every size-chart row is used by exactly one offer
- R-CAT-COUNT  every catalogue variant has exactly one catalogue image
- R-CAT-REC    that image is a `catalog` row of the variant's own record
- R-CAT-UNUSED / R-CAT-MULTI      every catalog row is used by exactly one variant
- R-VAL-TYPE   visible values are strings or null, except `price` (number) and `is_no_brand` / `verified` (boolean);
               a number anywhere else (e.g. store_id: 1298966) is an error (R4, CX-6-14)
- R-ID-SRC     no visible value (strings, and numbers written as text) equals a source id of the folder (GLAMI itemIds and
               labels), also with a file extension removed; checked in offers, catalog (nested supplier_codes included),
               catalog-images keys and values, stores, suppliers. Exempt: free-text fields copied from real titles
               (title_src, title_ar, title_en, brand, mpn, model_name), because a real code may coincide with a number;
               and a NUMERIC price (a text value in price is still compared - R5, CX-6-15).
"""
import collections, os

FREE_TEXT = {"title_src", "title_ar", "title_en", "brand", "mpn", "model_name"}
NUMBER_OK = {"price"}
BOOL_OK = {"is_no_brand", "verified"}

def _scalars(x, key=None):
    """(key, value) for every scalar; dict keys are yielded as values too (key '<key>')."""
    if isinstance(x, dict):
        for k, v in x.items():
            yield "<key>", k
            if k not in FREE_TEXT: yield from _scalars(v, k)
    elif isinstance(x, list):
        for v in x: yield from _scalars(v, key)
    else:
        yield key, x

def _is_str_list(v):
    return isinstance(v, list) and all(isinstance(s, str) and s for s in v)

def reference_errors(offers, truth, ci, ctruth, man, cat, stores, suppliers):
    err = []
    def e(rule, msg): err.append(f"[{rule}] {msg}")
    mrow = {(m["folder"], m["opaque"]): m for m in man}
    rec = {t["offer_id"]: t["record_id"] for t in truth}
    main_used, chart_used, cat_used = collections.Counter(), collections.Counter(), collections.Counter()
    for o in offers:
        imgs = o.get("images")
        if not _is_str_list(imgs) and imgs != []:
            e("R-IMG-TYPE", f"offer {o['offer_id']} images is {type(imgs).__name__}, not a list of file names"); continue
        if not imgs: e("R-IMG-EMPTY", f"offer {o['offer_id']} has no main image"); continue
        if len(set(imgs)) != len(imgs): e("R-IMG-DUP", f"offer {o['offer_id']} lists an image twice")
        for k, nm in enumerate(imgs):
            m = mrow.get(("images", nm))
            if k == 0:
                if not m or m["role"] != "main" or f"glami:{m['label']}" != rec.get(o["offer_id"]):
                    e("R-IMG-MAIN", f"offer {o['offer_id']} images[0] {nm} is not a main photo of its record")
                else: main_used[nm] += 1
            else:
                if not m or m["role"] != "size_chart_synthetic":
                    e("R-IMG-EXTRA", f"offer {o['offer_id']} extra image {nm} is not a size chart")
                else: chart_used[nm] += 1
    def use(rows, used, unused_rule, multi_rule, what):
        miss = rows - set(used); multi = [n for n, c in used.items() if c > 1]
        if miss: e(unused_rule, f"{len(miss)} {what} not used (e.g. {sorted(miss)[0]})")
        if multi: e(multi_rule, f"{len(multi)} {what} used more than once (e.g. {sorted(multi)[0]})")
    use({m["opaque"] for m in man if m["role"] == "main"}, main_used, "R-MAIN-UNUSED", "R-MAIN-MULTI", "main photos")
    use({m["opaque"] for m in man if m["role"] == "size_chart_synthetic"}, chart_used, "R-CHART-UNUSED", "R-CHART-MULTI", "size charts")
    for cv, names in ci.items():
        if not _is_str_list(names) and names != []:
            e("R-IMG-TYPE", f"variant {cv} catalogue images is {type(names).__name__}, not a list of file names"); continue
        if len(names) != 1: e("R-CAT-COUNT", f"variant {cv} has {len(names)} catalogue images (needs exactly 1)"); continue
        m = mrow.get(("catalog-images", names[0]))
        if not m or m["role"] != "catalog" or f"glami:{m['label']}" != ctruth.get(cv):
            e("R-CAT-REC", f"catalogue image {names[0]} does not belong to variant {cv}"); continue
        cat_used[names[0]] += 1
    use({m["opaque"] for m in man if m["role"] == "catalog"}, cat_used, "R-CAT-UNUSED", "R-CAT-MULTI", "catalogue images")
    src = {m["itemId"] for m in man if m["itemId"]} | {m["label"] for m in man if m["label"]}
    def norm(v):
        if isinstance(v, bool): return None
        if isinstance(v, int): return str(v)
        if isinstance(v, float): return str(int(v)) if v.is_integer() else repr(v)
        return v if isinstance(v, str) else None
    def hit(s): return s is not None and (s in src or os.path.splitext(s)[0] in src)
    for name, obj in (("offers", offers), ("catalog", cat), ("catalog-images", ci), ("stores", stores), ("suppliers", suppliers)):
        type_bad = id_bad = None
        for k, v in _scalars(obj):
            if v is None or isinstance(v, str): pass
            elif isinstance(v, bool): type_bad = type_bad or (None if k in BOOL_OK else (k, v))
            elif isinstance(v, (int, float)): type_bad = type_bad or (None if k in NUMBER_OK else (k, v))
            else: type_bad = type_bad or (k, v)
            numeric_price = k in NUMBER_OK and isinstance(v, (int, float)) and not isinstance(v, bool)
            if not numeric_price and hit(norm(v)): id_bad = id_bad or (k, v)   # R5, CX-6-15: only a real number in price is exempt
        if type_bad: e("R-VAL-TYPE", f"{name}: field {type_bad[0]!r} has a {type(type_bad[1]).__name__} value")
        if id_bad: e("R-ID-SRC", f"{name}: field {id_bad[0]!r} equals a source id")
    return err
