"""Shared helpers: normalisation, split buckets, VIA taxonomy."""
import hashlib, json, re, unicodedata

SPLIT_SALT = "via-lab-split-v1"          # recorded in the plan; never change after first use
LOCKED_MAX, DEV_MAX = 30, 80             # bucket <30 locked reserve, 30..79 dev, 80..99 validation

def norm(s) -> str:
    s = unicodedata.normalize("NFKC", str(s or "")).lower()
    return re.sub(r"[^\w]+", " ", s, flags=re.UNICODE).strip()

def bucket(group_key: str) -> int:
    return int(hashlib.sha256(f"{SPLIT_SALT}|{group_key}".encode()).hexdigest()[:8], 16) % 100

def split_of(group_key: str) -> str:
    b = bucket(group_key)
    return "locked" if b < LOCKED_MAX else ("dev" if b < DEV_MAX else "validation")

VIA_TYPES = {t["code"]: t for t in json.load(open(r"C:\fpwt\VIA-data\lab\catalog\via-types.json", encoding="utf-8"))}

def audience_ok(type_code: str, audience: str) -> bool:
    return audience in VIA_TYPES[type_code]["audiences"]


class UnionFind:
    def __init__(self): self.p = {}
    def find(self, x):
        self.p.setdefault(x, x)
        while self.p[x] != x:
            self.p[x] = self.p[self.p[x]]; x = self.p[x]
        return x
    def union(self, a, b):
        ra, rb = self.find(a), self.find(b)
        if ra != rb: self.p[max(ra, rb)] = min(ra, rb)
