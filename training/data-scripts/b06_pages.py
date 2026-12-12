import httpx, pyarrow.parquet as pq, io, sys
sys.path.insert(0,sys.argv[1]); from rangefile import RangeFile
REV="155003869a7feb0231efc1c1b79a0b2a2fa63fc9"
url=f"https://huggingface.co/datasets/zidcenek/GLAMI-Entity-Matching-Dataset/resolve/{REV}/images/shard-00000.parquet"
with httpx.Client(timeout=120,follow_redirects=True) as c:
    f=RangeFile(url,c); md=pq.ParquetFile(io.BufferedReader(f,buffer_size=1<<16)).metadata
    col=md.row_group(0).column(1)
    print("bytes col: has_offset_index",col.has_offset_index,"has_column_index",col.has_column_index,"data_page_offset",col.data_page_offset,"dict",col.has_dictionary_page,"encodings",col.encodings,"compression",col.compression, "uncompressed",col.total_uncompressed_size)
    print(md.created_by, md.format_version)
