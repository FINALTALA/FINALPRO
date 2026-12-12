import pandas as pd, sys, random
D=sys.argv[1]
ix=pd.read_csv(D+"/work/image-index.csv")
it=pd.read_csv(D+"/raw/glami-em/items_train.csv",usecols=["itemId","title","geo","price","label"])
it["listing"]=it.geo.astype(str)+"|"+it.title.astype(str).str.lower().str.strip()+"|"+it.price.astype(str)
m=it.merge(ix[["itemId","shard"]],on="itemId")
random.seed(20261211); order=list(range(42)); random.shuffle(order); print("shard order",order)
for k in (3,4,5,6,7,8):
    sub=m[m.shard.isin(order[:k])]
    g=sub.groupby("label"); nl=g.listing.nunique(); ng=g.geo.nunique()
    print(f"k={k} GB~{k*0.42:.1f} items {len(sub)} labels>=2 distinct listings {(nl>=2).sum()} of which multi-geo {((nl>=2)&(ng>=2)).sum()}")
