"""Read selected members of a remote ZIP (incl. ZIP64) via HTTP Range requests only.

Never downloads the whole archive. Every request is bounded and counted against a byte budget
stored in a JSON ledger; exceeding the budget raises before the request is sent.
"""
from __future__ import annotations
import json, os, struct, time, zlib
from dataclasses import dataclass
import httpx


class BudgetExceeded(RuntimeError):
    pass


class Ledger:
    def __init__(self, path: str, budget_bytes: int):
        self.path, self.budget = path, budget_bytes
        self.data = json.load(open(path)) if os.path.exists(path) else {"bytes": 0, "requests": 0, "log": []}

    def charge(self, n: int, what: str):
        if self.data["bytes"] + n > self.budget:
            raise BudgetExceeded(f"budget {self.budget} would be exceeded: used {self.data['bytes']} + {n} ({what})")
        self.data["bytes"] += n
        self.data["requests"] += 1
        if len(self.data["log"]) < 200 or n > 1_000_000:
            self.data["log"].append([time.strftime("%H:%M:%S"), n, what])
        json.dump(self.data, open(self.path, "w"), indent=0)


@dataclass
class Member:
    name: str
    method: int
    csize: int
    usize: int
    crc: int
    offset: int


class RemoteZip:
    def __init__(self, url: str, ledger: Ledger, timeout: float = 60):
        self.url, self.ledger = url, ledger
        self.client = httpx.Client(follow_redirects=True, timeout=timeout,
                                   headers={"User-Agent": "via-lab-research/0.1"})
        r = self.client.head(url)
        r.raise_for_status()
        self.size = int(r.headers["content-length"])

    def get(self, start: int, end: int, what: str) -> bytes:  # inclusive end
        n = end - start + 1
        self.ledger.charge(n, what)
        for attempt in range(4):
            try:
                r = self.client.get(self.url, headers={"Range": f"bytes={start}-{end}"})
                if r.status_code != 206:
                    raise RuntimeError(f"server did not honour Range (status {r.status_code}); stopping")
                if len(r.content) != n:
                    raise RuntimeError(f"short read {len(r.content)} != {n}")
                return r.content
            except (httpx.TransportError, RuntimeError) as e:
                if "did not honour" in str(e) or attempt == 3:
                    raise
                time.sleep(2 * (attempt + 1))

    def central_directory(self) -> list[Member]:
        tail_len = min(self.size, 65536 + 22 + 20)
        tail = self.get(self.size - tail_len, self.size - 1, "EOCD tail")
        i = tail.rfind(b"PK\x05\x06")
        if i < 0:
            raise RuntimeError("EOCD not found")
        (_, _, _, _, n_entries, cd_size, cd_off, _) = struct.unpack("<IHHHHIIH", tail[i:i + 22])
        if cd_off == 0xFFFFFFFF or n_entries == 0xFFFF or cd_size == 0xFFFFFFFF:  # ZIP64
            j = tail.rfind(b"PK\x06\x07", 0, i)
            (_, _, z64_eocd_off, _) = struct.unpack("<IIQI", tail[j:j + 20])
            rec = self.get(z64_eocd_off, z64_eocd_off + 56 - 1, "ZIP64 EOCD")
            (_, _, _, _, _, _, _, n_entries, cd_size, cd_off) = struct.unpack("<IQHHIIQQQQ", rec)
        cd = self.get(cd_off, cd_off + cd_size - 1, "central directory")
        out, p = [], 0
        while p < len(cd) and cd[p:p + 4] == b"PK\x01\x02":
            (_, _, _, flag, method, _, _, crc, csize, usize, nlen, xlen, clen, _, _, _, off) = \
                struct.unpack("<IHHHHHHIIIHHHHHII", cd[p:p + 46])
            name = cd[p + 46:p + 46 + nlen].decode("utf-8" if flag & 0x800 else "cp437")
            extra = cd[p + 46 + nlen:p + 46 + nlen + xlen]
            if 0xFFFFFFFF in (csize, usize, off):  # ZIP64 extended info
                q = 0
                while q + 4 <= len(extra):
                    hid, hsz = struct.unpack("<HH", extra[q:q + 4])
                    if hid == 1:
                        vals, k = extra[q + 4:q + 4 + hsz], 0
                        if usize == 0xFFFFFFFF: usize = struct.unpack("<Q", vals[k:k + 8])[0]; k += 8
                        if csize == 0xFFFFFFFF: csize = struct.unpack("<Q", vals[k:k + 8])[0]; k += 8
                        if off == 0xFFFFFFFF: off = struct.unpack("<Q", vals[k:k + 8])[0]; k += 8
                    q += 4 + hsz
            out.append(Member(name, method, csize, usize, crc, off))
            p += 46 + nlen + xlen + clen
        if len(out) != n_entries:
            raise RuntimeError(f"parsed {len(out)} entries, EOCD says {n_entries}")
        return out

    def read(self, m: Member) -> bytes:
        hdr = self.get(m.offset, m.offset + 30 - 1, f"local header {m.name}")
        nlen, xlen = struct.unpack("<HH", hdr[26:30])
        start = m.offset + 30 + nlen + xlen
        raw = self.get(start, start + m.csize - 1, m.name) if m.csize else b""
        if m.method == 0:
            data = raw
        elif m.method == 8:
            data = zlib.decompress(raw, -15)
        else:
            raise RuntimeError(f"unsupported compression {m.method} for {m.name}")
        if zlib.crc32(data) & 0xFFFFFFFF != m.crc:
            raise RuntimeError(f"CRC mismatch for {m.name}")
        return data
