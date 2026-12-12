"""Download the pilot's source images (ABO small 256px via public HTTPS; SHF members via Range).

Images are stored under RANDOM opaque names (no item_id / timestamp in file names), EXIF is not
kept (images are re-encoded only for SHF downscaling), and a private manifest maps
opaque name -> source. A global byte budget (1 GB) covers ALL downloads of the pilot.
Usage: python fetch_images.py abo|shf
"""
import csv, hashlib, io, json, os, secrets, sys, time
from concurrent.futures import ThreadPoolExecutor
import httpx
from PIL import Image
from remote_zip import Ledger, RemoteZip, Member

LAB = r"C:\fpwt\VIA-data\lab"
IMG_DIR = LAB + r"\sources\images"            # opaque-named source images
MANIFEST = LAB + r"\truth\image-manifest.csv"  # PRIVATE: opaque name -> source (evaluator only)
os.makedirs(IMG_DIR, exist_ok=True); os.makedirs(os.path.dirname(MANIFEST), exist_ok=True)
budget = Ledger(LAB + r"\sources\pilot-download-budget.json", 1_000_000_000)
MAX_IMAGES = 1500

def existing():
    if not os.path.exists(MANIFEST): return {}
    return {r["source_ref"]: r for r in csv.DictReader(open(MANIFEST, encoding="utf-8"))}

def record(rows):
    new = not os.path.exists(MANIFEST)
    with open(MANIFEST, "a", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, ["opaque", "source", "source_ref", "record_id", "role", "bytes", "sha256", "width", "height"])
        if new: w.writeheader()
        w.writerows(rows)

def save_jpeg(data: bytes, max_side: int | None):
    im = Image.open(io.BytesIO(data)); im.load()
    if max_side and max(im.size) > max_side:
        im.thumbnail((max_side, max_side))
    im = im.convert("RGB")
    buf = io.BytesIO(); im.save(buf, "JPEG", quality=88)      # re-encode: drops EXIF/metadata
    out = buf.getvalue(); name = secrets.token_hex(8) + ".jpg"
    open(os.path.join(IMG_DIR, name), "wb").write(out)
    return name, out, im.size

have = existing()
mode = sys.argv[1]
if mode == "abo":
    recs = json.load(open(LAB + r"\catalog\pilot-abo.json", encoding="utf-8"))
    paths = {}
    import gzip
    with gzip.open(r"C:\fpwt\VIA-data\abo-4.1\raw\images\images.csv.gz", "rt", encoding="utf-8") as f:
        for r in csv.DictReader(f): paths[r["image_id"]] = r["path"]
    jobs = []
    for r in recs:
        for role, iid in zip(["main", "alt1", "alt2"], r["images"][:3]):
            jobs.append((r["record_id"], role, iid))
    uniq = {}
    for rid, role, iid in jobs: uniq.setdefault(iid, (rid, role))
    todo = [iid for iid in uniq if f"abo:{iid}" not in have]
    if len(have) + len(todo) > MAX_IMAGES: sys.exit(f"STOP: image cap {MAX_IMAGES} would be exceeded")
    client = httpx.Client(timeout=30, headers={"User-Agent": "via-lab-research/0.1"})
    def get(iid):
        url = f"https://amazon-berkeley-objects.s3.amazonaws.com/images/small/{paths[iid]}"
        rsp = client.get(url); rsp.raise_for_status()
        budget.charge(len(rsp.content), "abo " + iid)
        name, out, size = save_jpeg(rsp.content, None)
        rid, role = uniq[iid]
        return dict(opaque=name, source="ABO", source_ref=f"abo:{iid}", record_id=rid, role=role, bytes=len(out),
                    sha256=hashlib.sha256(out).hexdigest(), width=size[0], height=size[1])
    with ThreadPoolExecutor(6) as ex: rows = list(ex.map(get, todo))
    record(rows)
    print(f"ABO images saved {len(rows)} (unique image ids {len(uniq)}), budget used {budget.data['bytes']/1e6:.1f} MB")
elif mode == "shf":
    recs = json.load(open(LAB + r"\catalog\pilot-shf.json", encoding="utf-8"))
    idx = {r["name"]: r for r in csv.DictReader(open(LAB + r"\sources\shf\zip-index.csv", encoding="utf-8"))}
    jobs = [(r["record_id"], role, member) for r in recs for role, member in r["image_members"].items()]
    todo = [j for j in jobs if f"shf:{j[2]}" not in have]
    if len(have) + len(todo) > MAX_IMAGES: sys.exit(f"STOP: image cap {MAX_IMAGES} would be exceeded ({len(have)}+{len(todo)})")
    need = sum(int(idx[m]["csize"]) + 200 for _, _, m in todo)
    if budget.data["bytes"] + need > budget.budget: sys.exit(f"STOP: byte budget would be exceeded (need {need/1e6:.0f} MB)")
    z = RemoteZip("https://zenodo.org/records/13788681/files/clothing_v3.zip?download=1",
                  Ledger(LAB + r"\sources\shf\download-ledger.json", 1_000_000_000), timeout=60)
    import struct, threading, zlib
    rl_lock, last = threading.Lock(), [0.0]
    def rate_limit():                       # Zenodo: 133 requests / 60 s  -> stay at <= 2 req/s
        with rl_lock:
            wait = last[0] + 0.5 - time.time()
            if wait > 0: time.sleep(wait)
            last[0] = time.time()
    def get(job):
        rid, role, mem = job; r = idx[mem]
        m = Member(mem, int(r["method"]), int(r["csize"]), int(r["usize"]), int(r["crc"]), int(r["offset"]))
        end = m.offset + 30 + len(mem.encode()) + 64 + m.csize        # ONE request: header + name + extra + data
        for attempt in range(8):
            rate_limit()
            z.ledger.charge(end - m.offset + 1, mem)
            try:
                resp = z.client.get(z.url, headers={"Range": f"bytes={m.offset}-{end}"})
            except Exception:
                time.sleep(5); continue
            if resp.status_code == 206: break
            if resp.status_code == 429: time.sleep(min(65, int(resp.headers.get("retry-after", "60") or 60) + 2)); continue
            time.sleep(5 * (attempt + 1))
        else:
            raise RuntimeError(f"failed {mem}")
        b = resp.content; n2, x2 = struct.unpack("<HH", b[26:30]); s = 30 + n2 + x2
        raw = b[s:s + m.csize]; data = raw if m.method == 0 else zlib.decompress(raw, -15)
        if zlib.crc32(data) & 0xFFFFFFFF != m.crc: raise RuntimeError(f"CRC {mem}")
        budget.charge(end - m.offset + 1, "shf " + mem)
        name, out, size = save_jpeg(data, 1024)        # keep up to 1024px, drop metadata
        return dict(opaque=name, source="SHF", source_ref=f"shf:{mem}", record_id=rid, role=role, bytes=len(out),
                    sha256=hashlib.sha256(out).hexdigest(), width=size[0], height=size[1])
    rows = []
    with ThreadPoolExecutor(3) as ex:
        for i, row in enumerate(ex.map(get, todo), 1):
            rows.append(row)
            if i % 50 == 0: record(rows); rows = []; print(f"{i}/{len(todo)} budget {budget.data['bytes']/1e6:.0f} MB", flush=True)
    record(rows)
    print(f"SHF images saved {len(todo)}, budget used {budget.data['bytes']/1e6:.1f} MB")
