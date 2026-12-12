"""Build the Second-Hand Fashion zip index (central directory only) and save it as CSV."""
import csv, sys
from collections import Counter
from remote_zip import Ledger, RemoteZip

URL = "https://zenodo.org/records/13788681/files/clothing_v3.zip?download=1"
OUT = r"C:\fpwt\VIA-data\lab\sources\shf"
ledger = Ledger(OUT + r"\download-ledger.json", budget_bytes=1_000_000_000)
z = RemoteZip(URL, ledger)
members = z.central_directory()
with open(OUT + r"\zip-index.csv", "w", newline="", encoding="utf-8") as f:
    w = csv.writer(f); w.writerow(["name", "method", "csize", "usize", "crc", "offset"])
    for m in members: w.writerow([m.name, m.method, m.csize, m.usize, m.crc, m.offset])
ext = Counter(m.name.rsplit(".", 1)[-1].lower() if "." in m.name.rsplit("/", 1)[-1] else "<dir>" for m in members)
top = Counter("/".join(m.name.split("/")[:2]) for m in members)
print("archive size", z.size, "entries", len(members), "by extension", dict(ext))
print("top-level folders", top.most_common(12))
print("jpg csize avg", sum(m.csize for m in members if m.name.lower().endswith(".jpg")) // max(1, ext["jpg"]))
print("sample names", [m.name for m in members[:3]], [m.name for m in members if m.name.endswith(".json")][:3])
print("ledger bytes", ledger.data["bytes"], "requests", ledger.data["requests"])
