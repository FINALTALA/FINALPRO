import numpy as np, pandas as pd, sys, collections, json
D=sys.argv[1]
it=pd.read_parquet(D+"/work/stage-b-items.parquet") if False else None
# recompute on all extracted images (before collapse) from work/img via stage-a selection is heavy; use stage-b items + re-hash not needed:
import glob, imagehash
from PIL import Image
a=pd.read_parquet(D+"/work/stage-a-items.parquet")[["itemId","label","title"]]
labs=pd.read_parquet(D+"/work/stage-a-labels.parquet")[["label","model_group","brand"]]
rows=[]
for f in glob.glob(D+"/work/img/*"):
    iid=int(f.replace("\\","/").split("/")[-1].split(".")[0]); rows.append((iid,f))
df=pd.DataFrame(rows,columns=["itemId","f"]).merge(a,on="itemId").merge(labs,on="label")
df["ph"]=[int(str(imagehash.phash(Image.open(f).convert("RGB"))),16) for f in df.f]
ph=df.ph.to_numpy(dtype=np.uint64); grp=df.model_group.to_numpy(); br=df.brand.fillna("").to_numpy()
def pc(a):
    a=a-((a>>np.uint64(1))&np.uint64(0x5555555555555555));a=(a&np.uint64(0x3333333333333333))+((a>>np.uint64(2))&np.uint64(0x3333333333333333))
    a=(a+(a>>np.uint64(4)))&np.uint64(0x0F0F0F0F0F0F0F0F);return (a*np.uint64(0x0101010101010101))>>np.uint64(56)
cnt=collections.Counter(); samebrand=collections.Counter(); ex=[]
for i in range(0,len(ph),2000):
    d=pc(ph[i:i+2000,None]^ph[None,:]); ii,jj=np.nonzero(d<=4)
    for a_,b_ in zip(ii+i,jj):
        if a_<b_ and grp[a_]!=grp[b_]:
            k=int(d[a_-i,b_]); cnt[k]+=1
            if br[a_] and br[a_]==br[b_]: samebrand[k]+=1
            if k<=1 and len(ex)<12: ex.append((df.f.iloc[a_],df.f.iloc[b_],df.title.iloc[a_][:60],df.title.iloc[b_][:60],k))
print("cross-group pairs by distance",dict(sorted(cnt.items())),"same brand",dict(sorted(samebrand.items())),"images",len(df))
for e in ex: print(e)
