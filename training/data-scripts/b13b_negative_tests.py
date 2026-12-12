"""Phase 6 negative tests for b13_checks.reference_errors (R3: CX-6-11, CX-6-5; R4: CX-6-12/13/14).
Loads the validation split read-only, mutates in-memory copies only. Baseline -> no errors. Each case names the rule id(s) it
must trigger; a case passes only if EVERY expected rule id appears, so removing that rule makes the case fail (other rules
cannot satisfy it). Each case also prints the full set of rule ids it produced, and `exact` cases must produce ONLY their rules.
Usage: python -I -X utf8 b13b_negative_tests.py <data-dir>"""
import copy, csv, json, os, re, sys
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from b13_checks import reference_errors
D = sys.argv[1]; F = D + "/validation"; T = D + "/truth/validation"
base = dict(
    offers=[json.loads(l) for l in open(F + "/offers.jsonl", encoding="utf-8")],
    truth=[json.loads(l) for l in open(T + "/offers-truth.jsonl", encoding="utf-8")],
    ci=json.load(open(F + "/catalog-images.json", encoding="utf-8")),
    ctruth=json.load(open(T + "/catalog-truth.json", encoding="utf-8")),
    man=list(csv.DictReader(open(T + "/image-manifest.csv", encoding="utf-8"))),
    cat=json.load(open(F + "/catalog.json", encoding="utf-8")),
    stores=json.load(open(F + "/stores.json", encoding="utf-8")),
    suppliers=json.load(open(F + "/suppliers.json", encoding="utf-8")))
rec = {t["offer_id"]: t["record_id"] for t in base["truth"]}
src_item = next(m["itemId"] for m in base["man"] if m["itemId"])
src_label = next(m["label"] for m in base["man"] if m["label"])
OF = base["offers"]
i0 = 0; i1 = next(i for i, o in enumerate(OF) if rec[o["offer_id"]] != rec[OF[0]["offer_id"]])
i_plain = next(i for i, o in enumerate(OF) if len(o["images"]) == 1)                       # no size chart
i_chart = next(i for i, o in enumerate(OF) if len(o["images"]) > 1)                        # has a size chart
i_other = next(i for i, o in enumerate(OF) if len(o["images"]) == 1 and i != i_plain)
cvA = next(iter(base["ci"])); cvB = next(k for k in base["ci"] if base["ctruth"][k] != base["ctruth"][cvA])

def c_empty_offer(d): d["offers"][i0]["images"] = []
def c_offer_images_object(d): d["offers"][i0]["images"] = {n: True for n in OF[i0]["images"]}   # same, correct names
def c_dup_in_offer(d): d["offers"][i_plain]["images"] = OF[i_plain]["images"] * 2
def c_swap_main(d): d["offers"][i0]["images"][0], d["offers"][i1]["images"][0] = OF[i1]["images"][0], OF[i0]["images"][0]
def c_extra_not_chart(d): d["offers"][i_plain]["images"] = OF[i_plain]["images"] + [OF[i_other]["images"][0]]
def c_main_unused(d): d["offers"].pop(i_plain); d["truth"] = [t for t in d["truth"] if t["offer_id"] != OF[i_plain]["offer_id"]]
def c_main_multi_all_used(d):          # a second offer of the SAME record re-uses the main photo; every main row is still used
    o = copy.deepcopy(OF[i_plain]); o["offer_id"] = "of_negtest00001"; d["offers"].append(o)
    d["truth"].append({**next(t for t in d["truth"] if t["offer_id"] == OF[i_plain]["offer_id"]), "offer_id": o["offer_id"]})
def c_chart_unused(d): d["offers"][i_chart]["images"] = OF[i_chart]["images"][:1]
def c_chart_multi(d): d["offers"][i_plain]["images"] = OF[i_plain]["images"] + [OF[i_chart]["images"][1]]
def c_empty_catimg(d): d["ci"][cvA] = []
def c_catimg_two(d): d["ci"][cvA] = base["ci"][cvA] + base["ci"][cvB]
def c_catimg_object(d): d["ci"][cvA] = {n: True for n in base["ci"][cvA]}
def c_swap_catimg(d): d["ci"][cvA], d["ci"][cvB] = base["ci"][cvB], base["ci"][cvA]
def c_cat_unused(d): d["ci"].pop(cvA)
def c_cat_multi(d): d["ci"]["cv_negtest00001"] = list(base["ci"][cvA]); d["ctruth"]["cv_negtest00001"] = base["ctruth"][cvA]
def c_catimg_key_srcid(d):             # key renamed to a source id; truth renamed too, so only the id rule can fire
    d["ci"][src_item] = d["ci"].pop(cvA); d["ctruth"][src_item] = d["ctruth"].pop(cvA)
def c_store_srcid(d): d["offers"][i0]["store_id"] = src_item
def c_store_srcid_number(d): d["offers"][i0]["store_id"] = int(src_item)
def c_supcode_srcid(d): d["offers"][i0]["supplier_code"] = src_item
def c_supplier_list_srcid(d): d["suppliers"][0]["supplier_id"] = src_item
def c_store_list_label(d): d["stores"][0]["name"] = src_label
def c_catalog_supplier_codes(d):       # the real nested path canonical_variants[].supplier_codes[].code
    d["cat"]["canonical_variants"][0]["supplier_codes"] = [{"supplier_id": "SUP1", "code": src_item}]
def c_catalog_supplier_codes_number(d):
    d["cat"]["canonical_variants"][0]["supplier_codes"] = [{"supplier_id": "SUP1", "code": int(src_item)}]
def c_bool_in_id(d): d["offers"][i0]["store_id"] = True
def c_number_in_text_field(d): d["offers"][i0]["currency"] = 978
def c_price_text_srcid(d): d["offers"][i0]["price"] = src_item                 # R5, CX-6-15
def c_price_number_equal_srcid(d): d["offers"][i0]["price"] = float(src_item)  # a legitimate number stays accepted

# (case, expected rule ids, exact = must produce only these)
cases = [(c_empty_offer, {"R-IMG-EMPTY"}, False), (c_offer_images_object, {"R-IMG-TYPE"}, False),
         (c_dup_in_offer, {"R-IMG-DUP"}, False), (c_swap_main, {"R-IMG-MAIN"}, False),
         (c_extra_not_chart, {"R-IMG-EXTRA"}, True), (c_main_unused, {"R-MAIN-UNUSED"}, True),
         (c_main_multi_all_used, {"R-MAIN-MULTI"}, True), (c_chart_unused, {"R-CHART-UNUSED"}, True),
         (c_chart_multi, {"R-CHART-MULTI"}, True), (c_empty_catimg, {"R-CAT-COUNT"}, False),
         (c_catimg_two, {"R-CAT-COUNT"}, False), (c_catimg_object, {"R-IMG-TYPE"}, False),
         (c_swap_catimg, {"R-CAT-REC"}, False), (c_cat_unused, {"R-CAT-UNUSED"}, True),
         (c_cat_multi, {"R-CAT-MULTI"}, True), (c_catimg_key_srcid, {"R-ID-SRC"}, True),
         (c_store_srcid, {"R-ID-SRC"}, True), (c_store_srcid_number, {"R-VAL-TYPE", "R-ID-SRC"}, True),
         (c_supcode_srcid, {"R-ID-SRC"}, True), (c_supplier_list_srcid, {"R-ID-SRC"}, True),
         (c_store_list_label, {"R-ID-SRC"}, True), (c_catalog_supplier_codes, {"R-ID-SRC"}, True),
         (c_catalog_supplier_codes_number, {"R-VAL-TYPE", "R-ID-SRC"}, True),
         (c_bool_in_id, {"R-VAL-TYPE"}, True), (c_number_in_text_field, {"R-VAL-TYPE"}, True),
         (c_price_text_srcid, {"R-ID-SRC"}, True)]
clean_cases = [c_price_number_equal_srcid]          # must produce NO errors
ids = lambda errs: {re.match(r"\[([A-Z-]+)\]", x).group(1) for x in errs}
fails = 0
b = reference_errors(**copy.deepcopy(base)); print(f"baseline: {len(b)} errors {sorted(ids(b))}"); fails += bool(b)
for f, want, exact in cases:
    d = copy.deepcopy(base); f(d); got = ids(reference_errors(**d))
    ok = want <= got and (not exact or got == want); fails += not ok
    print(f"{'PASS' if ok else 'FAIL'} {f.__name__}: expected {sorted(want)}{' (exact)' if exact else ''}; got {sorted(got)}")
for f in clean_cases:
    d = copy.deepcopy(base); f(d); got = ids(reference_errors(**d)); ok = not got; fails += not ok
    print(f"{'PASS' if ok else 'FAIL'} {f.__name__}: expected no errors; got {sorted(got)}")
print(f"cases: {len(cases)} negative + {len(clean_cases)} clean"); print("RESULT", "PASS" if fails == 0 else f"FAIL ({fails})"); sys.exit(1 if fails else 0)
