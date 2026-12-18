import sys, json, statistics as st
from itertools import groupby
rows = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
key = lambda r: (r['num_variables'], r['bits'], r['pow'], r['fold'], 2 ** r['rate'])
for k, g in groupby(rows, key):
    g = list(g); p = [r['prove_ms'] for r in g]
    print("2^%d %db pow%d k%d rate1/%d" % k, 'n=%d prove med %.0f ms [%.0f-%.0f]  commit med %.0f  open med %.0f [%.0f-%.0f]  bytes %s  verify %.2f ms%s' % (
        len(g), st.median(p), min(p), max(p), st.median(r['commit_ms'] for r in g), st.median(r['open_ms'] for r in g),
        min(r['open_ms'] for r in g), max(r['open_ms'] for r in g), sorted(set(r['proof_bytes'] for r in g)),
        st.median(r['verify_ms'] for r in g), ('  mem %d MB' % max(r['wasm_memory_mb'] for r in g)) if 'wasm_memory_mb' in g[0] else ''))
