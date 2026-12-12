#!/bin/bash
# Resumable, sequential download of the selected GLAMI-EM image shards (pinned revision), sha256-verified.
REV=155003869a7feb0231efc1c1b79a0b2a2fa63fc9
DIR=/c/fpwt/VIA-data/lab-v2/data/raw/glami-em/images
cd $DIR
while read name sha size; do
  if [ -f "$name.ok" ]; then echo "$name already verified"; continue; fi
  for a in 1 2 3 4 5; do
    curl -sS -L -C - --retry 5 --retry-delay 10 --limit-rate 25M -o "$name" "https://huggingface.co/datasets/zidcenek/GLAMI-Entity-Matching-Dataset/resolve/$REV/images/$name"
    got=$(sha256sum "$name" | cut -d' ' -f1)
    if [ "$got" = "$sha" ]; then echo "$name sha OK $(date +%T)"; touch "$name.ok"; break; fi
    echo "$name sha MISMATCH attempt $a ($got)"; [ $(stat -c %s "$name") -ge $size ] && rm -f "$name"
  done
done < EXPECTED-sha256.txt
echo DONE
