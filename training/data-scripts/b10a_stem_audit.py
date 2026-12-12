# Which real title words does each type stem catch (first type word per title)? For reviewing ambiguous stems (CX-6-7).
import sys, collections, pandas as pd
src = open(sys.argv[1] + "/scripts/b10_stage_a.py", encoding="utf-8").read().split("\nrep = collections.OrderedDict()")[0]
g = {"__name__": "x"}; sys.argv = [sys.argv[0], sys.argv[1]]; exec(compile(src, "b10", "exec"), g)
it = pd.read_csv(sys.argv[1] + "/raw/glami-em/items_train.csv", usecols=["title"]).title.fillna("").astype(str)
hit = collections.defaultdict(collections.Counter)
for t in it.sample(300000, random_state=1):
    for w in g["WORD"].findall(t.lower()):
        m = next(((s, c) for s, c in g["STEM_LIST"] if ((w == s) if len(s) <= 3 else w.startswith(s))), None)
        if m: hit[m][w] += 1; break
for (s, c), cnt in sorted(hit.items(), key=lambda x: x[0][1]):
    words = [w for w, _ in cnt.most_common(12)]
    if any(not w.startswith(s) or len(w) > len(s) + 6 for w in words) or len(cnt) > 6:
        print(c, s, "|", " ".join(f"{w}:{n}" for w, n in cnt.most_common(12)))
