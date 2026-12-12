import csv, json, random, collections
from remote_zip import Ledger, RemoteZip, Member
OUT = r"C:\fpwt\VIA-data\lab\sources\shf"
rows = list(csv.DictReader(open(OUT + r"\zip-index.csv", encoding="utf-8")))
M = lambda r: Member(r["name"], int(r["method"]), int(r["csize"]), int(r["usize"]), int(r["crc"]), int(r["offset"]))
z = RemoteZip("https://zenodo.org/records/13788681/files/clothing_v3.zip?download=1", Ledger(OUT + r"\download-ledger.json", 1_000_000_000))
for r in rows:
    if r["name"].endswith((".md", ".py")):
        open(OUT + "\\" + r["name"].replace("/", "_"), "wb").write(z.read(M(r))); print("saved", r["name"], r["usize"])
random.seed(42)
js = [r for r in rows if r["name"].endswith(".json")]
keys = collections.Counter(); vals = collections.defaultdict(collections.Counter); samples = []
for r in random.sample(js, 40):
    d = json.loads(z.read(M(r)).decode("utf-8")); samples.append((r["name"], d))
    def walk(o, p=""):
        if isinstance(o, dict):
            for k, v in o.items(): walk(v, f"{p}.{k}" if p else k)
        else:
            keys[p] += 1
            if not isinstance(o, list) or len(str(o)) < 60: vals[p][str(o)[:50]] += 1
    walk(d)
json.dump(samples, open(OUT + r"\json-sample-40.json", "w", encoding="utf-8"), ensure_ascii=False, indent=1)
for k, n in keys.most_common():
    print(f"{n:3d} {k:40s} {', '.join(f'{v}({c})' for v, c in vals[k].most_common(8))[:220]}")
print("ledger", z.ledger.data["bytes"])
