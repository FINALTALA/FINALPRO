import httpx, pyarrow.parquet as pq, io, sys
REV="155003869a7feb0231efc1c1b79a0b2a2fa63fc9"
url=f"https://huggingface.co/datasets/zidcenek/GLAMI-Entity-Matching-Dataset/resolve/{REV}/images/shard-00000.parquet"
class RangeFile(io.RawIOBase):
    def __init__(s,url,c):
        s.url=url;s.c=c;s.pos=0
        r=c.head(url,follow_redirects=True);s.size=int(r.headers["content-length"]);s.final=str(r.url);s.bytes=0
    def seekable(s):return True
    def readable(s):return True
    def tell(s):return s.pos
    def seek(s,o,w=0):
        s.pos={0:o,1:s.pos+o,2:s.size+o}[w];return s.pos
    def readinto(s,b):
        n=min(len(b),s.size-s.pos)
        if n<=0:return 0
        r=s.c.get(s.final,headers={"Range":f"bytes={s.pos}-{s.pos+n-1}"});d=r.content;b[:len(d)]=d;s.pos+=len(d);s.bytes+=len(d);return len(d)
with httpx.Client(timeout=120,follow_redirects=True) as c:
    f=RangeFile(url,c); m=pq.ParquetFile(io.BufferedReader(f,buffer_size=1<<16)).metadata
    print("size MB",f.size/1e6,"rows",m.num_rows,"row groups",m.num_row_groups,"schema",m.schema.names)
    rg=m.row_group(0); print("rg0 rows",rg.num_rows,[ (rg.column(i).path_in_schema, rg.column(i).total_compressed_size) for i in range(rg.num_columns)])
    print("fetched KB",f.bytes/1e3)
