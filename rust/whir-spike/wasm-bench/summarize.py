import sys, json, statistics as st
# Groups runs by build, threads and shape (rows from before the threaded build count as one thread).
rows = [json.loads(l) for f in sys.argv[1:] for l in open(f) if l.strip()]
key = lambda r: (r.get('build', 'native'), r.get('threads', 1), r['num_variables'], r['bits'], r['pow'], r['fold'], 2 ** r['rate'])
groups = {}
for r in rows:
    groups.setdefault(key(r), []).append(r)
for k, g in groups.items():
    p = [r['prove_ms'] for r in g]
    print("%-7s t%-2d 2^%d %db pow%d k%d rate1/%d" % k, 'n=%d prove med %.0f ms [%.0f-%.0f]  commit med %.0f  open med %.0f [%.0f-%.0f]  bytes %s  verify %.2f ms%s' % (
        len(g), st.median(p), min(p), max(p), st.median(r['commit_ms'] for r in g), st.median(r['open_ms'] for r in g),
        min(r['open_ms'] for r in g), max(r['open_ms'] for r in g), sorted(set(r['proof_bytes'] for r in g)),
        st.median(r['verify_ms'] for r in g), ('  mem %d MB first proof, %d MB max' % (g[0]['wasm_memory_mb'], max(r['wasm_memory_mb'] for r in g))) if 'wasm_memory_mb' in g[0] else ''))
