import pandas as pd, sys, json
p=sys.argv[1]
df=pd.read_csv(p+"/items_train.csv",usecols=["itemId","price","colorTagIdsString","departmentIds","brandEditionTagId","title","geo","label"],dtype={"label":"Int64"})
print("rows",len(df),"items unique",df.itemId.nunique(),"label null",df.label.isna().sum())
g=df.dropna(subset=["label"]).groupby("label")
sz=g.size()
print("labels",len(sz)); print(sz.describe()); print(sz.value_counts().sort_index().head(12))
geos=g.geo.nunique(); print("labels with >=2 items",(sz>=2).sum(),"multi-geo(>=2 shops/countries)",(geos>=2).sum())
print("geo counts",df.geo.value_counts().to_dict())
print("dept top",df.departmentIds.value_counts().head(10).to_dict())
print("brandEdition notnull",df.brandEditionTagId.notna().mean())
t=pd.read_csv(p+"/items_test.csv",usecols=["itemId"]); print("test rows",len(t),"has label col? no")
