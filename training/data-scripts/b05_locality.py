import pandas as pd, sys
D=sys.argv[1]
ix=pd.read_csv(D+"/work/image-index.csv"); ix["blk"]=ix.shard*5+ix.rg
print("images",len(ix),"distinct items",ix.itemId.nunique(),"images per item",ix.groupby("itemId").size().value_counts().head(5).to_dict())
it=pd.read_csv(D+"/raw/glami-em/items_train.csv",usecols=["itemId","label"])
m=it.merge(ix,on="itemId",how="left"); print("train items without image",m.blk.isna().sum())
g=m.dropna(subset=["blk"]).groupby("label")
nb=g.blk.nunique(); sz=g.size()
print("blocks per label:",nb.describe().round(2).to_dict())
print("labels whose items fit in 1 block",(nb==1).mean().round(3),"<=2",(nb<=2).mean().round(3))
# order: is itemId ordering ~ block ordering?
print(ix.groupby("blk").itemId.agg(["min","max"]).head(6))
