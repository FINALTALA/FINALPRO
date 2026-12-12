"""Fetch a seeded random sample of Second-Hand Fashion label JSONs — resumable.

One bounded Range request per JSON (header+name+extra+data). Each result is appended to a JSONL
file immediately, so a stop/restart never re-downloads. Logs HTTP status counts (429 = throttled).
Usage: python shf_fetch_json.py <N> [workers]
"""
import csv, json, os, random, struct, sys, time, zlib, threading
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
import httpx
from remote_zip import Ledger, RemoteZip, Member

OUT = r"C:\fpwt\VIA-data\lab\sources\shf"
N = int(sys.argv[1]) if len(sys.argv) > 1 else 1500
W = int(sys.argv[2]) if len(sys.argv) > 2 else 3
JSONL = OUT + r"\labels-sample.jsonl"
rows = list(csv.DictReader(open(OUT + r"\zip-index.csv", encoding="utf-8")))
js = [r for r in rows if r["name"].endswith(".json") and "/labels_" in r["name"] and not r["name"].startswith("test100")]
random.seed(20261202)
pick = random.sample(js, min(N, len(js)))
done = set()
if os.path.exists(JSONL):
    for line in open(JSONL, encoding="utf-8"):
        try: done.add(json.loads(line)["name"])
        except Exception: pass
todo = [r for r in pick if r["name"] not in done]
ledger = Ledger(OUT + r"\download-ledger.json", 1_000_000_000)
z = RemoteZip("https://zenodo.org/records/13788681/files/clothing_v3.zip?download=1", ledger, timeout=30)
lock, status = threading.Lock(), Counter()
out = open(JSONL, "a", encoding="utf-8")

def fetch(r):
    m = Member(r["name"], int(r["method"]), int(r["csize"]), int(r["usize"]), int(r["crc"]), int(r["offset"]))
    end = m.offset + 30 + len(m.name.encode()) + 64 + m.csize
    for attempt in range(6):
        with lock: ledger.charge(end - m.offset + 1, m.name)
        try:
            resp = z.client.get(z.url, headers={"Range": f"bytes={m.offset}-{end}"})
        except httpx.TransportError:
            with lock: status["transport-error"] += 1
            time.sleep(3 * (attempt + 1)); continue
        with lock: status[resp.status_code] += 1
        if resp.status_code == 206: break
        if resp.status_code == 429:
            time.sleep(int(resp.headers.get("retry-after", "0") or 0) or 15 * (attempt + 1)); continue
        if resp.status_code >= 500:
            time.sleep(5 * (attempt + 1)); continue
        raise RuntimeError(f"HTTP {resp.status_code}")
    else:
        raise RuntimeError("retries exhausted")
    b = resp.content; n2, x2 = struct.unpack("<HH", b[26:30]); s = 30 + n2 + x2
    raw = b[s:s + m.csize]; data = raw if m.method == 0 else zlib.decompress(raw, -15)
    assert zlib.crc32(data) & 0xFFFFFFFF == m.crc, "CRC"
    rec = json.dumps({"name": m.name, "label": json.loads(data.decode("utf-8"))}, ensure_ascii=False)
    with lock: out.write(rec + "\n"); out.flush()

t0, ok, err = time.time(), 0, 0
print(f"sample {len(pick)}, already have {len(done)}, to fetch {len(todo)}, workers {W}", flush=True)
with ThreadPoolExecutor(max_workers=W) as ex:
    for i, f in enumerate(as_completed([ex.submit(fetch, r) for r in todo]), 1):
        try: f.result(); ok += 1
        except Exception as e: err += 1
        if i % 100 == 0:
            print(f"{i}/{len(todo)} {time.time()-t0:.0f}s ok={ok} err={err} status={dict(status)}", flush=True)
print(f"DONE ok={ok} err={err} {time.time()-t0:.0f}s status={dict(status)} ledger={ledger.data['bytes']/1e6:.1f}MB", flush=True)
