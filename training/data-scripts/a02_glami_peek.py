import pandas as pd
R='C:/fpwt/VIA-data/lab-v2/data/raw/glami-em/'
df=pd.read_csv(R+'items_train.csv',dtype=str)
vc=df.label.value_counts()
import random; random.seed(3)
for n in [2,4,8,14,30]:
    labs=[l for l,c in vc.items() if c==n]
    for l in random.sample(labs,2):
        s=df[df.label==l]
        print('=== label',l,n)
        for _,r in s.head(10).iterrows(): print(' ',r.geo,r.colorTagIdsString,r.departmentIds,'|',str(r.title)[:90],'|',str(r.description)[:80].replace('\n',' '))
