"""WHIR proof-size estimator for BN254 Fr + keccak Merkle trees (32-byte elements and digests).

Own model, written from the soundness formulas in the WHIR reference implementation
(src/decoding.rs, src/whir/params/security.rs; ProveKit whitepaper §6.4) - not their code.
Johnson regime, 'stepping' rate schedule (inverse rate grows by k-1 bits per round; RateSchedule::Stepping
in the reference). Calibrated 2026-12-18 against a measured reference run (BN254 Fr, keccak, 2^17, rate 1/2,
k=4, 100 bits, pow 20, adaptive schedule): same per-round query counts (187/87/56/33), and the byte model
fed that run's round layout gives 224,002 bytes vs 223,949 measured. Second run at the recommended shape
(2^17, rate 1/64, k=3, 128 bits, pow up to 24, stepping): same queries (36/27/22/18/16) and round layout;
77.8 KiB (~79.7 KB) measured vs 80,586 bytes modelled. Also measured at rate 1/64, stepping, pow up to 24:
2^17/100 bits/k3 58.8 KiB vs 60,520 B (queries 26/20/16/13/11), 2^18/128 bits/k4 82.9 KiB vs 85,734 B
(36/24/18/14). Queries match in every round; the model runs 0.5-1.2% high on size.
Merkle openings are deduplicated multiproofs (expected size by Monte Carlo).
"""
import math, random, json, sys, itertools
from functools import lru_cache

FIELD = 253.6  # log2 |BN254 Fr|
B = 32         # bytes per field element / digest

def johnson_query_bits(r):          # r = log2(1/rate)
    rho = 2.0 ** -r
    return -math.log2(math.sqrt(rho) * 1.05)

def johnson_list_log2(r):
    rho = 2.0 ** -r
    slack = math.sqrt(rho) / 20
    return -1.0 - math.log2(slack) + 0.5 * r

def mca_bits(d, r):                 # fold proximity-gap soundness (Johnson), bits
    mca = math.log2(2 * 10.5 ** 5 / 3) + d + 2.5 * r
    return FIELD - mca

@lru_cache(maxsize=None)
def multiproof_siblings(depth, t, trials=300):
    if t == 0: return 0.0
    tot = 0
    N = 1 << depth
    rng = random.Random(depth * 1000 + t)
    for _ in range(trials):
        nodes = set(rng.randrange(N) for _ in range(t))
        sib = 0
        for _lvl in range(depth):
            parents = set()
            for n in nodes:
                if (n ^ 1) not in nodes: sib += 1
                parents.add(n >> 1)
            # each pair counted twice when sibling missing? no: only when sibling absent
            nodes = parents
        tot += sib
    return tot / trials

def ood_samples(m_log2, list_log2, lam):
    t = 1
    while t * (FIELD - m_log2) - (2 * list_log2 - 1) < lam: t += 1
    return t

def estimate(n, r0, k, lam, pow_bits, k0=None, final_max=None):
    """n: log2 polynomial size; r0: initial log inverse rate; k: fold per round."""
    k0 = k0 or k
    need = lam - pow_bits
    rounds = []
    size = n; r = r0; fold = k0
    total = B  # initial Merkle root
    hashes = 0; fieldops = 0
    while size - fold >= k:   # standard rounds (remaining >= next folding, as in round_layout)
        d_code = size - fold + r          # log2 codeword length (leaves) of interleaved code
        b = johnson_query_bits(r)
        t = math.ceil(need / b)
        t = min(t, 1 << d_code)
        sib = multiproof_siblings(d_code, t)
        sumcheck = fold * 3               # degree-2 round polys, 3 coeffs each
        nxt = size - fold; r_next = r + fold - 1
        L = johnson_list_log2(r_next)
        ood = ood_samples(nxt, L, lam)
        # check fold soundness meets target without extra grinding
        sc_ok = mca_bits(size, r) >= lam - pow_bits
        bytes_ = B * (t * (1 << fold) + sib + sumcheck + ood + 1) + 8 * 2   # +root of next oracle, 2 PoW nonces
        rounds.append(dict(size=size, r=r, fold=fold, queries=t, leaves_log2=d_code, siblings=round(sib,1), ood=ood, sumcheck_ok=sc_ok, bytes=round(bytes_)))
        total += bytes_
        hashes += t * 1 + sib            # leaf hashes + path hashes (roughly)
        fieldops += t * (1 << fold) * 3
        size = nxt; r = r_next; fold = k
    # basecase (as in the reference layout): the remaining 2^size vector is sent in the clear; the last
    # oracle encodes it with interleaving 1 at the current rate, and t single-element openings tie them together.
    d_code = size + r
    b = johnson_query_bits(r)
    t = min(math.ceil(need / b), 1 << d_code)
    sib = multiproof_siblings(d_code, t)
    final_coeffs = 1 << size
    bytes_ = B * (t + sib + size * 3 + final_coeffs) + 8
    rounds.append(dict(final=True, size=size, r=r, queries=t, leaves_log2=d_code, siblings=round(sib,1), final_coeffs=final_coeffs, bytes=round(bytes_)))
    total += bytes_
    hashes += t + sib
    return dict(n=n, r0=r0, k=k, k0=k0, lam=lam, pow=pow_bits, bytes=round(total), kib=round(total/1024, 1),
                gas_floor=21000 + 40 * round(total), one_tx=total <= 94000, hashes=round(hashes), rounds=rounds)

CONSTRAINTS = 6690  # bytes, estimated: two sumchecks of about 14 rounds plus the column evaluations

def full_verifier(n, r0, k, lam, pow_bits, selectors=18):
    """The commitment opening plus the constraint check and a fixed 2^selectors commitment opened at the
    first round's positions. The last two fields split it over two transactions after the first round."""
    e = estimate(n, r0, k, lam, pow_bits)
    q = e["rounds"][0]["queries"]
    sel = round(B * (q * (1 << k) + multiproof_siblings(selectors - k + r0, q)))
    total = e["bytes"] + sel + CONSTRAINTS
    first = B + e["rounds"][0]["bytes"] + sel + CONSTRAINTS
    return dict(commitment=e["bytes"], selectors=sel, total=total, gas_floor=21000 + 40 * total,
                first_tx=first, second_tx=total - first)

if __name__ == "__main__":
    out = []
    for n, lam, r0, k, p in itertools.product([16, 17, 18, 19, 20], [100, 128], [1, 2, 3, 4, 5, 6], [3, 4, 5, 6], [16, 20, 24]):
        out.append(estimate(n, r0, k, lam, p))
    json.dump(out, open(sys.argv[1] if len(sys.argv) > 1 else "whir_estimates.json", "w"), indent=1)
    for n in [17, 18, 19]:
        for lam in [100, 128]:
            best = sorted([e for e in out if e["n"] == n and e["lam"] == lam], key=lambda e: e["bytes"])[:5]
            print(f"n=2^{n} lam={lam}:")
            for e in best:
                print(f"   r0=1/{2**e['r0']:<3} k={e['k']} pow={e['pow']:<2}  {e['kib']:6.1f} KiB  gas~{e['gas_floor']:,}  one_tx={e['one_tx']}  queries={[x['queries'] for x in e['rounds']]}")
    print("full verifier (bytes), k=3:")
    for n, r0, lam, p in [(17, 6, 100, 24), (17, 6, 110, 24), (17, 6, 128, 24), (18, 6, 100, 24), (18, 6, 128, 24),
                          (17, 5, 100, 20), (17, 5, 128, 20)]:
        print(f"   2^{n} rate 1/{2**r0} {lam} bits pow={p}: {full_verifier(n, r0, 3, lam, p)}")
