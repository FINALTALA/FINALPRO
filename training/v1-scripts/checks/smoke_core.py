"""L3 smoke test for the isolated VIA lab Python env (no external data, no models)."""
import importlib, os, sys, tempfile, pathlib

out = []
def ok(name, detail=""):
    out.append(f"OK   {name:<22} {detail}")

print("python", sys.version.split()[0], sys.executable)
for mod in ["numpy", "pandas", "pyarrow", "PIL", "imagehash", "cv2", "scipy", "sklearn",
            "statsmodels", "rapidfuzz", "openpyxl", "psycopg", "httpx", "tqdm", "yaml"]:
    m = importlib.import_module(mod)
    ok(f"import {mod}", getattr(m, "__version__", ""))

import numpy as np, pandas as pd
from PIL import Image, ImageOps
import imagehash, cv2
tmp = pathlib.Path(tempfile.mkdtemp(prefix="vialab-smoke-"))

# parquet round trip with Arabic text
df = pd.DataFrame({"title": ["حذاء رياضي أسود", "Black sneaker"], "price": [199.0, 49.5]})
df.to_parquet(tmp / "t.parquet"); assert pd.read_parquet(tmp / "t.parquet").equals(df); ok("pandas/pyarrow", "parquet round trip (Arabic)")

# image + perceptual hash: same image vs mirrored vs recompressed
rng = np.random.default_rng(7)
arr = (rng.random((256, 256, 3)) * 255).astype("uint8"); arr[64:192, 64:192] = [20, 20, 20]
img = Image.fromarray(arr); img.save(tmp / "a.jpg", quality=95); img.save(tmp / "b.jpg", quality=40)
h_a, h_b = imagehash.phash(Image.open(tmp / "a.jpg")), imagehash.phash(Image.open(tmp / "b.jpg"))
h_m = imagehash.phash(ImageOps.mirror(Image.open(tmp / "a.jpg")))
ok("pillow/imagehash", f"pHash distance: recompressed={h_a - h_b}, mirrored={h_a - h_m}")
small = cv2.resize(cv2.imread(str(tmp / "a.jpg")), (128, 128)); assert small.shape == (128, 128, 3); ok("opencv", "imread/resize")

# statistics: Clopper-Pearson one-sided 95% lower bound for n=870, k=3 errors (expected ~99.111%)
from scipy.stats import beta
n, k = 870, 3
lb = beta.ppf(0.05, n - k, k + 1)
ok("scipy (Clopper-Pearson)", f"n=870,k=3 lower bound = {lb*100:.3f}% (Node calc earlier: 99.111%)")
from statsmodels.stats.proportion import proportion_confint
lo, _ = proportion_confint(n - k, n, alpha=0.10, method="beta"); ok("statsmodels", f"beta CI lower (two-sided 90%) = {lo*100:.3f}%")
from sklearn.linear_model import LogisticRegression
X = rng.random((200, 3)); y = (X[:, 0] > 0.5).astype(int)
ok("scikit-learn", f"toy fit accuracy={LogisticRegression().fit(X, y).score(X, y):.2f}")

from rapidfuzz import fuzz
ok("rapidfuzz", f"ratio('حذاء رياضي أسود','حذاء رياضى اسود')={fuzz.ratio('حذاء رياضي أسود', 'حذاء رياضى اسود'):.1f}")

import openpyxl
wb = openpyxl.Workbook(); wb.active.append(["اسم المنتج", "SKU"]); wb.active.append(["فستان أحمر", "SUP-001"]); wb.save(tmp / "t.xlsx")
assert openpyxl.load_workbook(tmp / "t.xlsx").active["A2"].value == "فستان أحمر"; ok("openpyxl", "xlsx write/read (Arabic)")

# read-only connection to the LAB database only
import psycopg
secrets = dict(l.strip().split("=", 1) for l in open(r"C:\fpwt\VIA-data\lab\config\lab-secrets.env") if "=" in l)
with psycopg.connect(host="127.0.0.1", port=55482, dbname="via_lab_main", user="via_lab",
                     password=secrets["VIA_LAB_DB_PASSWORD"], connect_timeout=5) as c:
    c.read_only = True
    with c.cursor() as cur:
        cur.execute("select current_database(), inet_server_port(), (select count(*) from product_types), "
                    "(select count(*) from product_groups), (select count(*) from product_categories), "
                    "current_setting('transaction_read_only')")
        r = cur.fetchone()
ok("psycopg (lab DB, RO)", f"db={r[0]} port={r[1]} types/groups/categories={r[2]}/{r[3]}/{r[4]} read_only={r[5]}")

for f in tmp.iterdir(): f.unlink()
tmp.rmdir()
print("\n".join(out)); print(f"ALL {len(out)} CHECKS PASSED")
