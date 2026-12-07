#!/usr/bin/env python3
"""Independent Python reference for Shorproof's hashing, and the cross-language vector file.

Noir (circuits/lib vectors test), TypeScript (packages/sdk) and Solidity (contracts) must all
reproduce vectors/shorproof-v1.json exactly. Run: python3 -I vectors/gen_vectors.py
"""
import json, os

HERE = os.path.dirname(os.path.abspath(__file__))
PARAMS = os.path.join(HERE, "..", "packages", "sdk", "src", "crypto", "poseidon2-bn254-t4.json")
prm = json.load(open(PARAMS))
P = int(prm["field"], 16)
DIAG = [int(x, 16) for x in prm["internal_matrix_diagonal_minus_one"]]
RC = [[int(x, 16) for x in r] for r in prm["round_constants"]]

def ext(s):
    a, b, c, d = s
    t0 = a + b; t1 = c + d; t2 = 2 * b + t1; t3 = 2 * d + t0
    t4 = 4 * t1 + t3; t5 = 4 * t0 + t2
    return [(t3 + t5) % P, t5 % P, (t2 + t4) % P, t4 % P]

def internal(s):
    sm = sum(s) % P
    return [(s[i] * DIAG[i] + sm) % P for i in range(4)]

def permute(s):
    s = ext([x % P for x in s])
    for r in range(4):
        s = ext([pow((s[i] + RC[r][i]) % P, 5, P) for i in range(4)])
    for r in range(4, 60):
        s[0] = pow((s[0] + RC[r][0]) % P, 5, P)
        s = internal(s)
    for r in range(60, 64):
        s = ext([pow((s[i] + RC[r][i]) % P, 5, P) for i in range(4)])
    return s

def hash_(inp):
    """noir-lang/poseidon v0.4.0 Poseidon2::hash(input, len(input))."""
    n = len(inp); st = [0, 0, 0, (n << 64) % P]
    for k in range(n // 3):
        for i in range(3):
            st[i] = (st[i] + inp[3 * k + i]) % P
        st = permute(st)
    rem = n % 3
    for j in range(rem):
        st[j] = (st[j] + inp[n - rem + j]) % P
    if n == 0 or rem != 0:
        st = permute(st)
    return st[0]

T_AUTH, T_NK, T_NPK, T_CM, T_NF, T_NODE, T_PNOTE = (0x53500001 + i for i in range(7))
auth = lambda sk: hash_([T_AUTH, sk])
nk_of = lambda sk: hash_([T_NK, sk])
npk_of = lambda sk: hash_([T_NPK, auth(sk)])
partial = lambda npk, rho, pol: hash_([T_PNOTE, npk, rho, pol])
complete = lambda part, asset, value: hash_([T_CM, part, asset, value])
nullifier = lambda nk, cm, pos: hash_([T_NF, nk, cm, pos])
node = lambda l, r: hash_([T_NODE, l, r])
T_SWAP_RHO, T_ORDER, T_ORDER_HINT = 0x5350000b, 0x5350000d, 0x5350000e
swap_rho = lambda nk, nf0, i: hash_([T_SWAP_RHO, nk, nf0, i])
order_cm = lambda part, side, x, lim, fee: hash_([T_ORDER, part, side, x, lim, fee])
order_hint = lambda nk, nf0, x, lim: (x + lim * 2**112 + hash_([T_ORDER_HINT, nk, nf0])) % P

def zeros(depth=32):
    z = [0]
    for _ in range(depth):
        z.append(node(z[-1], z[-1]))
    return z  # z[depth] = root of the empty tree

def root_of(leaves, depth=32):
    z = zeros(depth); level = list(leaves)
    for d in range(depth):
        if len(level) % 2:
            level.append(z[d])
        level = [node(level[i], level[i + 1]) for i in range(0, len(level), 2)] or [z[d + 1]]
    return level[0]

def order_vector():
    """docs/BATCH.md: an order selling 40e18 of token B (side 1), limit 38e18, fee 1e18."""
    h = lambda x: "0x" + format(x, "064x")
    sk, nf0, side, x, lim, fee = 0x1234, 0x0bad, 1, 40 * 10**18, 38 * 10**18, 10**18
    nk = nk_of(sk); rho = swap_rho(nk, nf0, 1); part = partial(npk_of(sk), rho, 0)
    return {"sk": h(sk), "nk": h(nk), "nf0": h(nf0), "policy_hash": h(0), "rho": h(rho), "out_partial": h(part),
            "side": side, "amount_in": h(x), "min_out": h(lim), "fee": h(fee),
            "order": h(order_cm(part, side, x, lim, fee)), "hint": h(order_hint(nk, nf0, x, lim))}

if __name__ == "__main__":
    tv = prm["test_vector"]
    assert [hex(x) for x in permute([int(x, 16) for x in tv["input"]])] == [hex(int(x, 16)) for x in tv["output"]]
    h = lambda x: "0x" + format(x, "064x")
    sk, rho, asset, value, pos = 0x1234, 0xaa, 0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec, 10**18, 5
    npk = npk_of(sk); part = partial(npk, rho, 0); cm = complete(part, asset, value)
    z = zeros()
    leaves = [1, 2, 3]
    out = {
        "version": "shorproof-v1",
        "generator": "vectors/gen_vectors.py (independent Python reference)",
        "domains": {k: h(v) for k, v in dict(T_AUTH=T_AUTH, T_NK=T_NK, T_NPK=T_NPK, T_CM=T_CM, T_NF=T_NF, T_NODE=T_NODE, T_PNOTE=T_PNOTE).items()},
        "permutation": {"input": [h(x) for x in [0, 1, 2, 3]], "output": [h(x) for x in permute([0, 1, 2, 3])]},
        "hash": [{"input": [h(x) for x in v], "output": h(hash_(v))} for v in ([1, 2], [1, 2, 3], [1, 2, 3, 4], [1, 2, 3, 4, 5, 6])],
        "note": {"sk": h(sk), "auth": h(auth(sk)), "nk": h(nk_of(sk)), "npk": h(npk), "rho": h(rho), "policy_hash": h(0),
                 "partial": h(part), "asset": h(asset), "value": h(value), "cm": h(cm), "position": pos,
                 "nullifier": h(nullifier(nk_of(sk), cm, pos))},
        "node": {"left": h(1), "right": h(2), "output": h(node(1, 2))},
        "zeros": [h(x) for x in z],
        "tree": {"depth": 32, "leaves": [h(x) for x in leaves],
                 "roots_after_each_insert": [h(root_of(leaves[:i + 1])) for i in range(len(leaves))]},
        "order": order_vector(),
    }
    dst = os.path.join(HERE, "shorproof-v1.json")
    json.dump(out, open(dst, "w"), indent=1)
    print("wrote", dst)
    print("cm", out["note"]["cm"], "| empty root", out["zeros"][32])
