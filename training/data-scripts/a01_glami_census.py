import pandas as pd, sys, collections
R='C:/fpwt/VIA-data/lab-v2/data/raw/glami-em/'
df=pd.read_csv(R+'items_train.csv',dtype=str)
print(df.shape); print(df.head(3).T)
print('labels',df.label.nunique())
vc=df.label.value_counts(); print(vc.describe()); print(vc.value_counts().sort_index().head(15))
print('geo',df.geo.value_counts().to_dict())
print('dept',df.departmentIds.value_counts().head(30).to_dict())
print('brandEdition nonnull',df.brandEditionTagId.notna().mean())
# geos per label
g=df.groupby('label').geo.nunique(); print('geos/label',g.value_counts().sort_index().to_dict())
t=pd.read_csv(R+'items_test.csv',dtype=str); print('test',t.shape, t.columns.tolist())
