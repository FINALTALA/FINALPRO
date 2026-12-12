import io
class RangeFile(io.RawIOBase):
    def __init__(s,url,c):
        s.c=c;s.pos=0;s.bytes=0
        r=c.head(url,follow_redirects=True);r.raise_for_status();s.size=int(r.headers["content-length"]);s.final=str(r.url)
    def seekable(s):return True
    def readable(s):return True
    def tell(s):return s.pos
    def seek(s,o,w=0):
        s.pos={0:o,1:s.pos+o,2:s.size+o}[w];return s.pos
    def readinto(s,b):
        n=min(len(b),s.size-s.pos)
        if n<=0:return 0
        r=s.c.get(s.final,headers={"Range":f"bytes={s.pos}-{s.pos+n-1}"});r.raise_for_status();d=r.content;b[:len(d)]=d;s.pos+=len(d);s.bytes+=len(d);return len(d)
