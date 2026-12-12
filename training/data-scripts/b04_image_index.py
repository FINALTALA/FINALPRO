# Build itemId -> (shard, row_group, row) by range-reading only the itemId column chunks. Read-only HTTP, no auth.
import httpx, pyarrow.parquet as pq, io, sys, csv, time
REV="155003869a7feb0231efc1c1b79a0b2a2fa63fc9"; out=sys.argv[1]
base=f"https://huggingface.co/datasets/zidcenek/GLAMI-Entity-Matching-Dataset/resolve/{REV}/images/"
sys.path.insert(0,sys.argv[2]); from rangefile import RangeFile
tot=0
with httpx.Client(timeout=180,follow_redirects=True) as c, open(out,"w",newline="") as fo:
    w=csv.writer(fo); w.writerow(["itemId","shard","rg","row"])
    for s in range(42):
        name=f"shard-{s:05d}.parquet"
        for attempt in range(5):
            try:
                f=RangeFile(base+name,c); pf=pq.ParquetFile(io.BufferedReader(f,buffer_size=1<<16))
                for g in range(pf.metadata.num_row_groups):
                    t=pf.read_row_group(g,columns=["itemId"])
                    for i,it in enumerate(t.column("itemId").to_pylist()): w.writerow([it,s,g,i])
                tot+=f.bytes; print(name,"ok rows",pf.metadata.num_rows,"MB so far",round(tot/1e6,1),flush=True); break
            except Exception as e:
                print(name,"retry",attempt,repr(e)[:120],flush=True); time.sleep(10*(attempt+1))
        else: sys.exit("failed "+name)
