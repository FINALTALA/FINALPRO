import pandas as pd, sys, random
p=sys.argv[1]; out=sys.argv[2]
df=pd.read_csv(p+"/items_train.csv",usecols=["itemId","price","colorTagIdsString","departmentIds","title","geo","label"])
g=df.groupby("label")
# colour consistency
cc=g.colorTagIdsString.nunique(dropna=False); print("labels with >1 distinct colour string",(cc>1).mean().round(4))
random.seed(20261211); labs=random.sample(list(g.groups.keys()),40)
with open(out,"w",encoding="utf8") as f:
  for L in labs:
    d=df[df.label==L].head(8)
    f.write(f"\n### label {L} (n={len(df[df.label==L])})\n")
    for _,r in d.iterrows(): f.write(f"- {r.geo} | col={r.colorTagIdsString} | dep={r.departmentIds} | {r.price} | {str(r.title)[:110]}\n")
print("written",out)
