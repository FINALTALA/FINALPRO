import pandas as pd, sys, re, collections
D=sys.argv[1]
it=pd.read_csv(D+"/raw/glami-em/items_train.csv",usecols=["title","geo"])
c=collections.Counter()
for t in it.title.astype(str):
    w=re.findall(r"[^\W\d_]{3,}",t.lower())
    for x in w[:2]: c[x]+=1
print(" ".join(f"{w}:{n}" for w,n in c.most_common(700)))
