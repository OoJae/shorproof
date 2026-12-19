"""Executable model of the constraint system in docs/spikes/CONSTRAINTS.md. Spike only, not a prover.

It lowers a compiled Noir circuit (the ACIR that `nargo compile --print-acir` prints) to the proposed
constraints, fills them with a real witness from `nargo execute`, checks every constraint, and runs the
constraint argument as prover and verifier. The WHIR opening is replaced by evaluating the vector directly.
Seeded random challenges stand in for Fiat-Shamir: this checks the algebra, not the transcript.

usage: model.py <poseidon2-bn254-t4.json> <circuit.acir> <witness.gz> <n: 14 or 15> [fixture.json [circuit.json]]
The last two arguments also write the circuit's table for contracts/test/WhirConstraintForms.t.sol, and the
table with the steps that fill a witness for ../prover.
"""
import gzip, json, random, re, sys
from collections import Counter

P = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001
BLOCKS = 128                      # Poseidon2 permutations (7 index bits)
SBOXES, WIDTH = 88, 4             # 8 full rounds x 4 + 56 partial; state width
PAD_ROWS = 3                      # 3 rows x 16 = 48 random cells per Merkle column, at least one per query
DUMMY_PRODUCTS = 4                # random product rows
DUMMY_DIGITS = 256                # random base-4 digits
ONE = -1                          # key of the constant term in an affine form: it stands for a cell fixed to 1
DEPTH = 32                        # levels of a Merkle path
OUTPUTS = [(5, 7, 1, 3), (4, 6, 1, 1), (1, 3, 5, 7), (1, 1, 4, 6)]       # a permutation's outputs, by its last four S-boxes


# ---------------------------------------------------------------- Poseidon2 as linear maps between S-boxes
class Poseidon2:
    def __init__(self, path):
        j = json.load(open(path))
        self.diag = [int(x, 16) for x in j["internal_matrix_diagonal_minus_one"]]
        self.rc = [[int(x, 16) for x in r] for r in j["round_constants"]]
        # one entry per S-box: (round, position)
        self.boxes = [(r, i) for r in range(64) for i in (range(4) if r < 4 or r >= 60 else [0])]
        assert len(self.boxes) == SBOXES

    @staticmethod
    def external(s):
        a, b, c, d = s
        return [(5*a + 7*b + c + 3*d) % P, (4*a + 6*b + c + d) % P, (a + 3*b + 5*c + 7*d) % P, (a + b + 4*c + 6*d) % P]

    def internal(self, s):
        t = sum(s)
        return [(t + self.diag[i] * s[i]) % P for i in range(4)]

    def walk(self, state, sbox, constants=True):
        """Run the permutation, asking `sbox(k, x)` for the output of S-box k on input x."""
        k, s = 0, self.external(state)
        for r in range(64):
            full = r < 4 or r >= 60
            for i in (range(4) if full else [0]):
                s[i] = sbox(k, (s[i] + (self.rc[r][i] if constants else 0)) % P)
                k += 1
            s = self.external(s) if full else self.internal(s)
        return s


# ---------------------------------------------------------------- layout
class Layout:
    """Cell (s, p) = row s of block p. Index bits, most significant first: p's top 3, s, p's low 4. The top 3
    are WHIR's first fold, so each of the 8 Merkle columns holds 16 blocks and ends in the pad rows."""
    def __init__(self, n):
        self.n, self.sbits = n, n - 7
        rows = 1 << self.sbits
        self.pads = range(rows - PAD_ROWS, rows)
        self.inp = rows - PAD_ROWS - 1 - WIDTH
        self.box = self.inp - SBOXES
        self.glue_rows = 8 if n == 14 else 24
        self.digit_rows = self.box - self.glue_rows
        self.glue = [(s, p) for s in list(range(self.digit_rows, self.box)) + [rows - PAD_ROWS - 1] for p in range(BLOCKS)]
        self.bits = self.digit_rows       # level p's bit is cell (bits, p)

    def index(self, s, p):
        return (p >> 4) << (self.n - 3) | s << 4 | (p & 15)

    def split(self, point):
        return point[:3] + point[3 + self.sbits:], point[3:3 + self.sbits]     # (p part, s part)


# ---------------------------------------------------------------- ACIR -> constraints
def add(a, b, k=1):
    out = dict(a)
    for c, v in b.items():
        out[c] = (out.get(c, 0) + k * v) % P
    return {c: v for c, v in out.items() if v}

def inverse(m):
    n = len(m); m = [[x % P for x in r] + [int(i == j) for j in range(n)] for i, r in enumerate(m)]
    for i in range(n):
        j = next(j for j in range(i, n) if m[j][i]); m[i], m[j] = m[j], m[i]
        k = pow(m[i][i], -1, P); m[i] = [x * k % P for x in m[i]]
        for j in range(n):
            if j != i: k = m[j][i]; m[j] = [(x - k * y) % P for x, y in zip(m[j], m[i])]
    return [r[n:] for r in m]
FROM_OUTPUTS = inverse([list(c) for c in zip(*OUTPUTS)])

def scale(a, k): return add({}, a, k)
def const(v): return {ONE: v % P} if v % P else {}
def is_const(a): return all(c == ONE for c in a)

def merkle_paths(lines):
    """The Merkle paths, as line number of each level's permutation -> (level, node, bit, left, right), and the
    lines they replace. A level compiles to
        a = sibling * bit,  d = -bit * node,  d = left - node - a,  d = sibling - right - a,
        node' = Poseidon2(T, left, right, iv)
    which says that (left, right) is (node, sibling), swapped if bit is 1. For bits that is the same as
        bit * (left + right - 2 node) = left - node
    for some sibling, and nothing else may mention the sibling, a, d, left or right, or the hash's other outputs."""
    num = lambda l: [int(x) for x in re.findall(r"w(\d+)", l)]
    rules = [l if l.startswith(("ASSERT", "BLACKBOX", "INIT", "READ", "WRITE", "public")) else "" for l in lines]
    uses = {}                                  # witness -> the lines that mention it
    for i, l in enumerate(rules):
        for w in num(l): uses.setdefault(w, []).append(i)
    booleans = {num(l)[0] for l in rules if re.fullmatch(r"BLACKBOX::RANGE input: w\d+, bits: 1", l)}
    constants = {num(l)[0]: int(l.split(" = ")[1]) for l in rules if re.fullmatch(r"ASSERT w\d+ = \d+", l)}
    terms = lambda l: sorted(l.split(" = ")[1].replace("- ", "-").replace("+ ", "").split())
    def match(i):
        T, left, right, iv, *outs = num(rules[i])
        if T not in constants or iv not in constants or any(len(uses[w]) != 2 for w in (left, right)): return
        if uses[outs[0]][0] != i or any(len(uses[w]) != 1 for w in outs[1:]): return
        three, four = uses[left][0], uses[right][0]
        if not all(re.fullmatch(r"ASSERT w\d+ = -?w\d+ [+-] w\d+ [+-] w\d+", rules[j]) for j in (three, four)): return
        d, *rest = num(rules[three]); seen = set(rest) & set(num(rules[four])[1:])
        if len(seen) != 1 or num(rules[four])[0] != d: return
        a = seen.pop(); other = lambda j, x: next((w for w in num(rules[j])[1:] if w not in (a, x)), None)
        node, sibling = other(three, left), other(four, right)
        if None in (node, sibling) or not len(uses[a]) == len(uses[d]) == 3 or len(uses[sibling]) != 2 or uses[sibling][0] != uses[a][0]: return
        one, two = uses[a][0], uses[d][0]
        bit = next((w for w in num(rules[one])[1:] if w != sibling), None)
        products = [rules[one] in (f"ASSERT w{a} = w{x}*w{y}" for x, y in ((bit, sibling), (sibling, bit))),
                    rules[two] in (f"ASSERT w{d} = -w{x}*w{y}" for x, y in ((bit, node), (node, bit)))]
        sums = [terms(rules[three]) == sorted([f"w{left}", f"-w{node}", f"-w{a}"]), terms(rules[four]) == sorted([f"w{sibling}", f"-w{right}", f"-w{a}"])]
        if bit in booleans and all(products + sums): return (node, bit, left, right, outs, constants[T], constants[iv]), {one, two, three, four}
    levels, replaced, above = {}, set(), None
    for i, l in enumerate(rules):
        if not l.startswith("BLACKBOX::POSEIDON2") or not (found := match(i)): continue
        level, rows = found
        assert len(levels) % DEPTH == 0 or level[0] == above, "a level that doesn't continue the one below"
        levels[i] = (len(levels), *level); above = level[4][0]
        replaced |= rows
    assert len(levels) in (0, 2 * DEPTH) and len({l[6:] for l in levels.values()}) <= 1
    bits = [l[2] for l in levels.values()]; assert len(set(bits)) == len(bits)
    return levels, replaced

class System:
    LIMIT = 4                                 # entries a form may have before it gets a cell of its own

    def __init__(self, n, pos, witness, levels={}):
        self.L, self.pos, self.wit = Layout(n), pos, witness
        self.env, self.mem = {}, {}
        self.cells = {}                       # (s, p) -> value
        self.products = []                    # (A, B, C): A*B = C
        # (form, runs, value): form + sum over runs = value. In order: `known` values, the Merkle levels' constant
        # inputs, the other permutations' `wires`, and the rest, with those that have runs last.
        self.known, self.wires, self.linear = [], [], []
        self.steps = []                       # how a prover fills the cells from a circuit witness
        # The Merkle levels' blocks and product rows come first, then as many product rows for the bits.
        self.levels, self.leaves = len(levels), []
        self.bit_cells = {bit: (self.L.bits, p) for p, _, bit, *_ in levels.values()}
        self.constants = next(iter(levels.values()))[6:] if levels else None
        self.products = [None] * (2 * self.levels)
        if levels: self.L.glue = [c for c in self.L.glue if c[0] != self.L.bits or c[1] >= self.levels]
        self.perms, self.next_glue, self.next_digit = self.levels, 0, 0
        self.ranged, self.bools, self.kinds, self.names = set(), set(), Counter(), {}
        self.one = self.L.glue[0]             # the cell every constant multiplies; its row pins it to 1
        self.cell(1, "one"); self.known.append(({self.one: 1}, [], 1))

    # cells
    def value(self, a): return sum(v * (1 if c == ONE else self.cells[c]) for c, v in a.items()) % P

    def cell(self, v, *step):
        c = self.L.glue[self.next_glue]; self.next_glue += 1
        self.cells[c] = v % P; self.steps.append((step[0], c, *step[1:]))
        return {c: 1}

    def get(self, w):
        if w in self.bit_cells and w not in self.env:
            c = self.bit_cells[w]; self.cells[c] = self.wit[w]; self.steps.append(("witness", c, w))
            self.env[w] = {c: 1}; self.names[c] = w
        if w not in self.env:
            self.env[w] = self.cell(self.wit[w], "witness", w); self.names[next(iter(self.env[w]))] = w
        return self.env[w]

    def product(self, a, b, c):
        if self.index_runs(c)[1]:             # only linear rows have runs
            d = self.cell(self.value(c), "linear", c); self.zero(add(c, d, -1)); c = d
        self.products.append((a, b, c))

    def zero(self, a, runs=()):
        """a = the sum over runs, where a run is (first cell, length, weight, base): weight * sum_j base^j cell_j."""
        a, more = self.index_runs(a); runs = [*runs, *more]
        if a or runs: self.linear.append((a, runs, 0))

    def index_runs(self, a):
        """Splits off the bits of a path when they add up to its index."""
        runs = []
        for path in range(self.levels // DEPTH):
            cells = [(self.L.bits, path * DEPTH + j) for j in range(DEPTH)]; w = a.get(cells[0])
            if w and all(a.get(c) == (w << j) % P for j, c in enumerate(cells)):
                a = {c: v for c, v in a.items() if c not in cells}
                runs.append((self.L.bits * BLOCKS + path * DEPTH, DEPTH, -w % P, 2))
        return a, runs

    def entries(self, a):
        """A form as the table writes it. There, the rows of a permutation's last four S-boxes stand for its four
        outputs, the only way they are ever used."""
        out, first, last = {}, self.L.box + SBOXES - 4, {}
        for c, v in a.items():
            if c != ONE and first <= c[0] < first + 4: last.setdefault(c[1], [0] * 4)[c[0] - first] = v
            else: out[c] = v
        for p, x in last.items():
            for i, r in enumerate(FROM_OUTPUTS):
                if v := sum(a * b for a, b in zip(r, x)) % P: out[(first + i, p)] = v
        return out

    def define(self, w, a):
        if len(self.entries(a)) > self.LIMIT: # keep the forms the verifier evaluates short
            c = self.cell(self.value(a), "linear", a); self.zero(add(a, c, -1)); a = c
        self.env[w] = a

    def times(self, a, b):
        if is_const(a): return scale(b, a.get(ONE, 0))
        if is_const(b): return scale(a, b.get(ONE, 0))
        t = self.cell(self.value(a) * self.value(b), "product", a, b); self.product(a, b, t)
        return t

    def boolean(self, a):
        key = frozenset(a.items())
        if key not in self.bools and not is_const(a):
            self.bools.add(key); self.product(a, add(a, const(-1)), {})

    # opcodes
    def expression(self, text):
        quad, lin = [], []
        for sign, term in re.findall(r"([+-]?)\s*([\dw*]+)", text):
            k = P - 1 if sign == "-" else 1; ws = []
            for f in term.split("*"):
                if f[0] == "w": ws.append(int(f[1:]))
                else: k = k * int(f) % P
            (quad if len(ws) == 2 else lin).append((k, ws))
        return quad, lin

    def affine(self, text):
        quad, lin = self.expression(text); assert not quad
        a = {}
        for k, ws in lin: a = add(a, self.get(ws[0]) if ws else const(1), k)
        return a

    def assertion(self, lhs, rhs):
        quad, lin = self.expression(rhs)
        if lhs != "0": lin.append((P - 1, [int(lhs[1:])]))
        in_quad = {w for _, ws in quad for w in ws}
        fresh = [w for _, ws in lin for w in ws if w not in self.env and w not in in_quad]
        target = next((w for w in reversed(fresh) if fresh.count(w) == 1), None)
        a = {}
        for k, ws in lin:
            if ws and ws[0] == target: tk = k; continue
            a = add(a, self.get(ws[0]) if ws else const(1), k)
        ps = [(scale(self.get(ws[0]), k), self.get(ws[1])) for k, ws in quad]
        live = [(x, y) for x, y in ps if not (is_const(x) or is_const(y))]
        for x, y in ps:
            if is_const(x) or is_const(y): a = add(a, self.times(x, y))
        if target is not None:                # target = -(a + products) / tk
            for x, y in live: a = add(a, self.times(x, y))
            self.define(target, scale(a, -pow(tk, -1, P)))
        elif live:
            for x, y in live[:-1]: a = add(a, self.times(x, y))
            self.product(*live[-1], scale(a, -1))
        else:
            self.zero(a)

    def range(self, w, bits):
        if (w, bits) in self.ranged: return
        self.ranged.add((w, bits)); a = self.get(w)
        if bits == 1: return None if w in self.bit_cells else self.boolean(a)
        assert bits % 2 == 0
        v, left, weight, runs = self.value(a), bits // 2, 1, []
        while left:                           # aligned power-of-two runs: their weights 4^j are a product
            size = min(128, 1 << (left.bit_length() - 1))
            start = -(-self.next_digit // size) * size
            runs.append((start, size, weight, 4))
            for j in range(size):
                self.cells[((start + j) // BLOCKS, (start + j) % BLOCKS)] = v & 3; v >>= 2
            self.next_digit, weight, left = start + size, weight * 4 ** size % P, left - size
        assert v == 0, "value out of range"
        self.steps.append(("digits", a, [r[:2] for r in runs]))
        self.zero(a, runs)

    def permutation(self, ins, outs):
        p, L = self.perms, self.L; self.perms += 1
        vals = [self.value(a) for a in ins]
        for i, a in enumerate(ins):
            self.cells[(L.inp + i, p)] = vals[i]; self.wires.append((add(a, {(L.inp + i, p): 1}, -1), [], 0))
        self.block(p, vals); self.steps.append(("permutation", p, ins, outs))
        self.outputs(p, outs)

    def level(self, p, node, bit, left, right, outs, T, iv):
        """One level of a Merkle path, in block p."""
        L = self.L; inp = [(L.inp + i, p) for i in range(4)]; vals = [T, self.wit[left], self.wit[right], iv]
        self.kinds["permutation"] += 1; self.cells.update(zip(inp, vals)); self.block(p, vals)
        self.steps.append(("level", p, left, right, outs))
        bit, node = self.get(bit), self.env[node]; assert bit == {(L.bits, p): 1}
        if p % DEPTH == 0: self.leaves.append(node)
        else: assert self.entries(node) == {(L.box + SBOXES - 4, p - 1): 1}
        self.products[p] = (bit, add({inp[1]: 1, inp[2]: 1}, node, -2), add({inp[1]: 1}, node, -1))
        self.products[self.levels + p] = (bit, add(bit, const(-1)), {})
        self.outputs(p, outs)

    def outputs(self, p, outs):
        last = [{(self.L.box + SBOXES - 4 + i, p): 1} for i in range(4)]
        for w, row in zip(outs, OUTPUTS):
            a = {}
            for k, x in zip(row, last): a = add(a, x, k)
            assert self.value(a) == self.wit[w], "Poseidon2 mismatch"
            assert w not in self.env; self.env[w] = a

    def block(self, p, vals):
        def sbox(k, x):
            self.cells[(self.L.box + k, p)] = y = pow(x, 5, P)
            return y
        self.pos.walk(vals, sbox)

    def select(self, arr, i):
        """One-hot selection vector for index i into an array of this length."""
        if len(arr) == 2:
            self.boolean(i); return [add(const(1), i, -1), i]
        v = self.value(i); s = [self.cell(int(v == j), "equals", i, j) for j in range(1, len(arr))]
        s.insert(0, {ONE: 1})
        for x in s[1:]: s[0] = add(s[0], x, -1)
        for x in s: self.boolean(x)
        total = scale(i, -1)
        for j, x in enumerate(s): total = add(total, x, j)
        self.zero(total)
        return s

    def line(self, l):
        num = lambda t: [int(x) for x in re.findall(r"w(\d+)", t)]
        l = l.split("//")[0].strip()
        if l.startswith("public parameters"):
            self.public = num(l)
            for w in self.public: self.known.append((self.get(w), [], self.wit[w]))
        elif l.startswith("ASSERT"):
            self.kinds["assert"] += 1; self.assertion(*[x.strip() for x in l[6:].split("=", 1)])
        elif l.startswith("BLACKBOX::RANGE"):
            self.kinds["range"] += 1; w, b = re.search(r"input: w(\d+), bits: (\d+)", l).groups(); self.range(int(w), int(b))
        elif l.startswith("BLACKBOX::POSEIDON2"):
            self.kinds["permutation"] += 1; i, o = l.split("outputs:"); self.permutation([self.get(w) for w in num(i.split("inputs:")[1])], num(o))
        elif l.startswith("INIT"):
            b, ws = re.match(r"INIT (b\d+) = (.*)", l).groups(); self.mem[b] = [self.get(w) for w in num(ws)]
        elif l.startswith("READ"):
            self.kinds["memory"] += 1
            w, b, i = re.match(r"READ w(\d+) = (b\d+)\[(.*)\]", l).groups(); arr = self.mem[b]; i = self.affine(i)
            s = self.select(arr, i)
            if len(arr) == 2: a = add(arr[0], self.times(i, add(arr[1], arr[0], -1)))
            else:
                a = {}
                for x, m in zip(s, arr): a = add(a, self.times(x, m))
            if int(w) in self.env: self.zero(add(a, self.env[int(w)], -1))
            else: self.define(int(w), a)
        elif l.startswith("WRITE"):
            self.kinds["memory"] += 1
            b, i, v = re.match(r"WRITE (b\d+)\[(.*)\] = (.*)", l).groups(); arr = self.mem[b]; v = self.affine(v)
            s = self.select(arr, self.affine(i))
            self.mem[b] = [add(m, self.times(x, add(v, m, -1))) for x, m in zip(s, arr)]
        elif l.startswith("BLACKBOX"): raise SystemExit("unsupported: " + l)
        elif l.startswith(("BRILLIG", "func", "private", "return", "Compiled")) or not l: pass
        else: raise SystemExit("unsupported: " + l)

    def finish(self, rng):
        """Everything unused becomes randomness the zero-knowledge argument needs, or zero."""
        L = self.L
        self.used = dict(glue=self.next_glue, digits=self.next_digit, products=len(self.products))
        constants = [({(L.inp + i, p): 1, ONE: -v % P}, [], 0) for i, v in zip((0, 3), self.constants or ()) for p in range(self.levels)]
        self.linear.sort(key=lambda row: bool(row[1]))
        self.ranged = sum(bool(row[1]) for row in self.linear)
        self.linear = self.known + constants + self.wires + self.linear
        for _ in range(DUMMY_PRODUCTS):
            a, b = self.cell(rng.randrange(P), "random"), self.cell(rng.randrange(P), "random"); self.product(a, b, self.cell(self.value(a) * self.value(b), "product", a, b))
        bits = lambda m: max(1, (m - 1).bit_length())
        self.rounds = max(14, 7 + bits(L.digit_rows), bits(len(self.products)))
        while L.glue[self.next_glue][1]: self.next_glue += 1               # the mask is one row's first cells
        self.mask = [self.cell(rng.randrange(P), "random") for _ in range(1 + 5 * self.rounds)]
        for j in range(self.next_digit, L.digit_rows * BLOCKS): self.cells[(j // BLOCKS, j % BLOCKS)] = rng.randrange(4)
        assert L.digit_rows * BLOCKS - self.next_digit >= DUMMY_DIGITS, "no room for dummy digits"
        for p in range(self.perms, BLOCKS):
            vals = [rng.randrange(P) for _ in range(4)]
            for i, v in enumerate(vals): self.cells[(L.inp + i, p)] = v
            self.block(p, vals)
        for s in L.pads:
            for p in range(BLOCKS): self.cells[(s, p)] = rng.randrange(P)
        W = [0] * (1 << L.n)
        for (s, p), v in self.cells.items(): W[L.index(s, p)] = v
        return W


# ---------------------------------------------------------------- the argument
def eq_table(r):
    t = [1]
    for x in r: t = [v for y in t for v in (y * (1 - x) % P, y * x % P)]
    return t

def digit_poly(d): return d * (d - 1) * (d - 2) * (d - 3) % P

def oracles(S, W):
    """The virtual vectors of the zerocheck, as tables over (p, k), (p, j) and product rows."""
    L, pos = S.L, S.pos; K = 128
    inn, out = [0] * (BLOCKS * K), [0] * (BLOCKS * K)
    for p in range(BLOCKS):
        def sbox(k, x):
            inn[p * K + k] = x; out[p * K + k] = y = W[L.index(L.box + k, p)]
            return y
        pos.walk([W[L.index(L.inp + i, p)] for i in range(4)], sbox)
    J = 1 << (L.digit_rows - 1).bit_length()
    dig = [W[L.index(j, p)] if j < L.digit_rows else 0 for p in range(BLOCKS) for j in range(J)]
    ev = lambda a: sum(v * (1 if c == ONE else W[L.index(*c)]) for c, v in a.items()) % P
    m = 1 << max(1, (len(S.products) - 1).bit_length())
    abc = [[ev(r[i]) for r in S.products] + [0] * (m - len(S.products)) for i in range(3)]
    return inn, out, dig, abc

def holds(S, W):
    """Every constraint, checked directly."""
    inn, out, dig, (a, b, c) = oracles(S, W)
    if any(pow(x, 5, P) != y for x, y in zip(inn, out)): return "sbox"
    if any(digit_poly(d) for d in dig): return "digit"
    if any((x * y - z) % P for x, y, z in zip(a, b, c)): return "product"
    for a, runs, value in S.linear:
        t = -value + sum(v * (1 if x == ONE else W[S.L.index(*x)]) for x, v in a.items())
        for start, size, w, base in runs:
            t -= w * sum(W[S.L.index((start + j) // BLOCKS, (start + j) % BLOCKS)] * base ** j for j in range(size))
        if t % P: return "linear"

def interpolate(ys, x):
    t = 0
    for i, y in enumerate(ys):
        num = den = 1
        for j in range(len(ys)):
            if j != i: num = num * (x - j) % P; den = den * (i - j) % P
        t += y * num * pow(den, -1, P)
    return t % P

def argue(S, W, rng, R=None):
    """Prover and verifier of the constraint argument. Returns (accepted, field elements sent)."""
    L, n = S.L, S.L.n
    inn, out, dig, (a, b, c) = oracles(S, W)
    rv = S.rounds
    ch = lambda k=None: rng.randrange(P) if k is None else [rng.randrange(P) for _ in range(k)]
    sent = 0
    tau, lam = ch(rv), ch()
    g = [W[L.index(*next(iter(x)))] for x in S.mask]    # g0 + sum_j sum_e g[j][e] x_j^e
    gj = lambda j, x: sum(g[1 + 5 * j + e] * pow(x, e + 1, P) for e in range(5)) % P
    G = (g[0] + sum((1 - t) * gj(j, 0) + t * gj(j, 1) for j, t in enumerate(tau))) % P; sent += 1
    eta = ch(); claim = eta * G % P
    T = [inn, out, dig, a, b, c]
    point, gdone = [], g[0]
    E = eq_table(tau)
    tails = [sum((1 - t) * gj(j, 0) + t * gj(j, 1) for j, t in enumerate(tau) if j > i) for i in range(rv)]
    for i in range(rv):
        half = len(E) // 2; scale_ = pow((1 - tau[i]) % P, -1, P)    # eq over the remaining variables
        E = [E[x] * scale_ % P for x in range(half)]
        live = [len(t) == 2 * half for t in T]                       # shorter tables join when their variables come up
        ys = []
        for X in range(6):
            U = [[(t[x] + X * (t[x + half] - t[x])) % P for x in range(half)] if l else t for t, l in zip(T, live)]
            z = lambda t, x: t[x & (len(t) - 1)] if len(t) < half else t[x]
            s = 0
            for x in range(half):
                u0 = z(U[0], x)
                s += E[x] * ((pow(u0, 5, P) - z(U[1], x)) + lam * digit_poly(z(U[2], x)) + lam * lam * (z(U[3], x) * z(U[4], x) - z(U[5], x)))
            ys.append((s + eta * (gdone + gj(i, X) + tails[i])) % P)
        sent += 5                                                     # the sixth value follows from the claim
        if ((1 - tau[i]) * ys[0] + tau[i] * ys[1] - claim) % P: return False, sent
        r = ch(); point.append(r); claim = interpolate(ys, r); gdone = (gdone + gj(i, r)) % P
        T = [[(t[x] + r * (t[x + half] - t[x])) % P for x in range(half)] if l else t for t, l in zip(T, live)]
    ein, eout, ed, ea, eb, ec = [t[0] for t in T]; sent += 6
    # eta times the mask's value: the verifier solves for it, so the sumcheck's last equation holds by construction
    eg = (claim - (pow(ein, 5, P) - eout) - lam * digit_poly(ed) - lam * lam * (ea * eb - ec)) % P

    # one linear claim <phi, W> = sigma for everything
    gam, beta = ch(), ch()
    V = Forms(S, point, gam, beta, eta, len(dig), len(a))
    sigma = sum(pow(gam, i, P) * v for i, v in enumerate([ein, eout, ed, ea, eb, ec, eg]))
    sigma += pow(gam, 7, P) * sum(pow(beta, i, P) * value for i, (_, _, value) in enumerate(S.linear))
    phi = V.dense()
    if R is None: R = [rng.randrange(P) for _ in W]
    sigmaR = sum(x * y for x, y in zip(phi, R)) % P; sent += 1
    r = ch()                                                          # WHIR's first folding challenge
    combined = [((1 - r) * x + r * y) % P for x, y in zip(W, R)]
    ok = sum(x * y for x, y in zip(phi, combined)) % P == ((1 - r) * sigma + r * sigmaR) % P
    # WHIR proves that claim and leaves phi's extension at a random point for the verifier
    rho = ch(n); t = eq_table(rho)
    assert sum(x * y for x, y in zip(phi, t)) % P == V.at(rho), "succinct form differs from the dense one"
    return ok, sent


class Forms:
    """phi, the one weight vector everything reduces to: dense for the prover, succinct for the verifier."""
    def __init__(self, S, point, gam, beta, eta, nd, nm):
        self.S, self.point, self.gam = S, point, gam
        n = len(point); self.rp, self.rk = point[n - 14:n - 7], point[n - 7:]
        self.rd, self.rm = point[n - (nd.bit_length() - 1):], point[n - (nm.bit_length() - 1):]
        self.beta = beta
        pos = S.pos
        self.sparse, self.uniform = Counter(), Counter(); self.runs = []
        # the round constants; like the constant terms of the sparse forms, they multiply the fixed cell
        ek = eq_table(self.rk); kappa = [0]
        pos.walk([0] * 4, lambda k, x: (kappa.__setitem__(0, (kappa[0] + ek[k] * x) % P), 0)[1])
        self._term(ONE, kappa[0])
        em = self.em = eq_table(self.rm)
        for i, row in enumerate(S.products):
            for j, form in enumerate(row):
                for c, v in form.items(): self._term(c, v * em[i] * pow(gam, 3 + j, P), i < 2 * S.levels)
        bp = pow(gam, 7, P); first = 1 + len(S.public)
        for i, (form, runs, _) in enumerate(S.linear):
            for c, v in form.items(): self._term(c, v * bp, first <= i < first + 2 * S.levels)
            self.runs += [(start, size, -w * bp % P, base) for start, size, w, base in runs]
            bp = bp * beta % P
        g6 = pow(gam, 6, P) * eta % P
        for i, c in enumerate(S.mask):
            x = 1 if i == 0 else pow(point[(i - 1) // 5], (i - 1) % 5 + 1, P)
            self._term(next(iter(c)), g6 * x)

    def _term(self, c, v, uniform=False):
        if c == ONE: c = self.S.one
        table = self.uniform if uniform else self.sparse
        table[c] = (table[c] + v) % P

    def dense(self):
        S, L = self.S, self.S.L; phi = [0] * (1 << L.n)
        for c, v in [*self.sparse.items(), *self.uniform.items()]: phi[L.index(*c)] += v
        for start, size, w, base in self.runs:
            for j in range(size): phi[L.index((start + j) // BLOCKS, (start + j) % BLOCKS)] += w * pow(base, j, P)
        ep, ek = eq_table(self.rp), eq_table(self.rk)
        # L transposed, one input cell at a time
        col = {}
        for s in list(range(L.inp, L.inp + 4)) + list(range(L.box, L.box + SBOXES)):
            acc = [0]
            def sbox(k, x): acc[0] += ek[k] * x; return int(s == L.box + k)
            S.pos.walk([int(s == L.inp + i) for i in range(4)], sbox, constants=False); col[s] = acc[0] % P
        ed = eq_table(self.rd); J = len(ed) // BLOCKS
        for p in range(BLOCKS):
            for s, v in col.items(): phi[L.index(s, p)] += ep[p] * v
            for k in range(SBOXES): phi[L.index(L.box + k, p)] += self.gam * ep[p] * ek[k]
            for j in range(L.digit_rows): phi[L.index(j, p)] += self.gam ** 2 * ed[p * J + j]
        return [x % P for x in phi]

    def at(self, rho):
        """What the contract computes: no table larger than 2^(n-7), no commitment to the circuit."""
        S, L = self.S, self.S.L
        rp, rs = L.split(rho); ep, es = eq_table(rp), eq_table(rs)
        pair = 1
        for x, y in zip(self.rp, rp): pair = pair * (1 - x - y + 2 * x * y) % P
        ek, acc = eq_table(self.rk), [0, 0]
        def sbox(k, x):
            y = es[L.box + k]; acc[0] += ek[k] * x; acc[1] += ek[k] * y; return y
        S.pos.walk([es[L.inp + i] for i in range(4)], sbox, constants=False)
        t = pair * (acc[0] + self.gam * acc[1])
        rdp, rdj = self.rd[:7], eq_table(self.rd[7:])
        pd = 1
        for x, y in zip(rdp, rp): pd = pd * (1 - x - y + 2 * x * y) % P
        t += self.gam ** 2 * pd * sum(rdj[j] * es[j] for j in range(L.digit_rows))
        for (s, p), v in self.sparse.items(): t += v * es[s] * ep[p]
        for start, size, w, base in self.runs:
            s, p, k = start // BLOCKS, start % BLOCKS, size.bit_length() - 1
            v = w * es[s]
            for b in range(7):
                x, bit = rp[6 - b], p >> b & 1
                v = v * ((1 - x + x * pow(base, 1 << b, P)) if b < k else (x if bit else 1 - x)) % P
            t += v
        if S.levels: t += self.merkle(rp, es, lambda f: sum(v * es[s] * ep[p] for (s, p), v in f.items()), es[S.one[0]] * ep[S.one[1]])
        return t % P

    def merkle(self, rp, es, sparse, one):
        """All 64 Merkle levels at once: level p's cells sit in block p and its rows are numbered p as well, so
        every sum over the levels is a product over the bits of p. A level reads the node of the one below, which
        takes the sum over p of eq(x, p) eq(y, p - 1)."""
        S, L, g = self.S, self.S.L, [pow(self.gam, i, P) for i in range(8)]
        x, y = self.rm[-6:], rp[1:]                                # high bit first: the path, then the level
        head = 1
        for r in self.rm[:-7]: head = head * (1 - r) % P           # the uniform rows come first
        bools = self.rm[-7]; select = 1 - bools                    # 64 rows for the pairs, then 64 for the bits
        same, below, carry = 1, 0, 1
        for u, v in zip(reversed(x[1:]), reversed(y[1:])):         # from the lowest bit: p = q + 1 flips q's lowest 0
            eq = (1 - u - v + 2 * u * v) % P
            same, below, carry = same * eq % P, (below * eq + carry * u * (1 - v)) % P, carry * (1 - u) * v % P
        block = head * (1 - rp[0]) * (1 - x[0] - y[0] + 2 * x[0] * y[0]) % P
        same, below = block * same % P, block * below % P
        bit, left, right = es[L.bits], es[L.inp + 1], es[L.inp + 2]
        t = same * (g[3] * bit + g[4] * (select * (left + right) + bools * bit) + g[5] * select * left)
        t -= g[4] * head * bools * one
        node = below * sum(v * es[L.box + SBOXES - 4 + k] for k, v in enumerate(OUTPUTS[0]))
        low = head
        for u in x[1:]: low = low * (1 - u) % P
        for i, leaf in enumerate(S.leaves): node += low * (x[0] if i else 1 - x[0]) * sparse(leaf)
        t -= select * (2 * g[4] + g[5]) * node
        # the rows for the two constants: T's, then iv's
        power, some, every = self.beta, 1 - rp[0], 1
        for v in reversed(y): some, every, power = some * (1 - v + v * power) % P, every * (1 + power) % P, power * power % P
        T, iv = S.constants; w = g[7] * pow(self.beta, 1 + len(S.public), P)        # power is now beta^64
        return t + w * (some * (es[L.inp] + power * es[L.inp + 3]) - every * (T + power * iv) * one)


def read_witness(path):
    d = gzip.open(path).read(); assert d[:6] == bytes([3, 0x91, 0x91, 0x92, 0, 0xde])   # one function, msgpack map
    n, i, w = int.from_bytes(d[6:8], "big"), 8, {}
    for _ in range(n):
        size = {0xcc: 1, 0xcd: 2, 0xce: 4}.get(d[i])
        if size is None: k, i = d[i], i + 1
        else: k, i = int.from_bytes(d[i + 1:i + 1 + size], "big"), i + 1 + size
        assert d[i] == 0xc4 and d[i + 1] == 32; w[k] = int.from_bytes(d[i + 2:i + 34], "big"); i += 34
    return w

def circuit_accepts(lines, w, pos):
    """The circuit's own rules, evaluated straight from the ACIR: an independent reference for `holds`."""
    num = lambda t: [int(x) for x in re.findall(r"w(\d+)", t)]
    expr = lambda t: eval(re.sub(r"w(\d+)", r"w[\1]", t), {"w": w}) % P
    mem = {}
    for l in lines:
        l = l.split("//")[0].strip()
        if l.startswith("ASSERT"):
            a, b = l[6:].split("=", 1)
            if expr(a) != expr(b): return False
        elif l.startswith("BLACKBOX::RANGE"):
            x, b = re.search(r"input: w(\d+), bits: (\d+)", l).groups()
            if w[int(x)] >> int(b): return False
        elif l.startswith("BLACKBOX::POSEIDON2"):
            i, o = l.split("outputs:")
            if pos.walk([w[x] for x in num(i.split("inputs:")[1])], lambda k, x: pow(x, 5, P)) != [w[x] for x in num(o)]: return False
        elif l.startswith("INIT"):
            b, ws = re.match(r"INIT (b\d+) = (.*)", l).groups(); mem[b] = [w[x] for x in num(ws)]
        elif l.startswith("READ"):
            x, b, i = re.match(r"READ w(\d+) = (b\d+)\[(.*)\]", l).groups(); i = expr(i)
            if i >= len(mem[b]) or mem[b][i] != w[int(x)]: return False
        elif l.startswith("WRITE"):
            b, i, v = re.match(r"WRITE (b\d+)\[(.*)\] = (.*)", l).groups(); i = expr(i)
            if i >= len(mem[b]): return False
            mem[b][i] = expr(v)
    return True

def load(poseidon, acir, witness, n):
    lines = [l.split("//")[0].strip() for l in open(acir).read().split("unconstrained func")[0].split("\n")]
    levels, replaced = merkle_paths(lines)
    S = System(n, Poseidon2(poseidon), read_witness(witness), levels)
    for i, l in enumerate(lines):
        if i in levels: S.level(*levels[i])
        elif i not in replaced: S.line(l)
    return S

def export(S, rng, out, circuit=None):
    """The circuit's table as the contract stores it, one random evaluation point and the expected result."""
    L = S.L
    point, gam, beta, eta, rho = [rng.randrange(P) for _ in range(S.rounds)], *[rng.randrange(P) for _ in range(3)], [rng.randrange(P) for _ in range(L.n)]
    logj, logm = (L.digit_rows - 1).bit_length(), max(1, (len(S.products) - 1).bit_length())
    V = Forms(S, point, gam, beta, eta, BLOCKS << logj, 1 << logm); phi = V.at(rho)
    coefs, b = [1, *(S.constants or ())], bytearray()
    def coef(v):
        v %= P
        if v not in coefs: coefs.append(v)
        assert len(coefs) <= 512; return coefs.index(v)
    count = Counter()
    def form(f):
        f = S.entries(f); cells = [(c, v) for c, v in f.items() if c != ONE]; assert len(cells) < 128
        b.append(len(cells) | (0x80 if ONE in f else 0))
        if ONE in f: b.extend(coef(f[ONE]).to_bytes(2, "big"))
        for (s, p), v in cells: b.extend((s << 16 | p << 9 | coef(v)).to_bytes(3, "big"))
        count.update(rows=1, entries=len(cells))
    # What has a closed form is left out: the Merkle levels' rows apart from the two leaves, and the wires' own cells.
    for f in S.leaves: form(f)
    for side in range(3):
        for row in S.products[2 * S.levels:]: form(row[side])
    wired, first = S.perms - S.levels, len(S.known) + 2 * S.levels
    for f, _, _ in S.known: form(f)
    for i, (f, _, _) in enumerate(S.linear[first:]):
        if i < 4 * wired: f = add(f, {(L.inp + i % 4, S.levels + i // 4): 1})
        form(f)
    for _, runs, _ in S.linear[len(S.linear) - S.ranged:]:
        for i, (start, size, w, base) in enumerate(runs):
            kind = size.bit_length() - 1 | (8 if base == 2 else 0) | (0x80 if i == len(runs) - 1 else 0)
            b.extend(start.to_bytes(2, "big") + bytes([kind]) + coef(-w).to_bytes(2, "big")); count["runs"] += 1
    masks = [c[0] * BLOCKS + c[1] for c in (next(iter(x)) for x in S.mask)]
    assert masks == list(range(masks[0], masks[0] + len(masks))) and masks[0] % BLOCKS == 0 and len(masks) <= BLOCKS
    blob = b"".join(x.to_bytes(32, "big") for x in [S.pos.rc[r][i] for r, i in S.pos.boxes] + coefs) + bytes(b)
    h = lambda x: "0x%064x" % x
    table = dict(shape=[len(coefs), len(S.products), logm, len(S.linear), L.digit_rows, logj, L.box, L.inp, len(masks), masks[0],
                        S.one[0] * BLOCKS + S.one[1], len(S.public), S.levels, wired, S.ranged],
                 diag=[h(x) for x in S.pos.diag], table="0x" + blob.hex())
    json.dump(dict(**table, point=[h(x) for x in point], gamma=h(gam), beta=h(beta), eta=h(eta), rho=[h(x) for x in rho], phi=h(phi)),
              open(out, "w"), indent=0)
    print(f"  contract table: {count['rows']} forms, {count['entries']} entries, {count['runs']} runs, {len(coefs)} coefficients, {len(blob)} bytes")
    if circuit is None: return
    # Steps in order, with cells as positions in the vector and forms as [cell, coefficient] pairs.
    at = lambda c: L.index(*(S.one if c == ONE else c))
    flat = lambda f: [[at(c), v if v < 1 << 31 else h(v)] for c, v in f.items()]
    steps = []
    for kind, *a in S.steps:
        if kind == "digits": a = [flat(a[0]), a[1]]
        elif kind == "level": pass
        elif kind == "permutation": a = [a[0], [flat(f) for f in a[1]], a[2]]
        else: a = [at(a[0])] + [flat(x) if isinstance(x, dict) else x for x in a[1:]]
        steps.append([kind, *a])
    with open(circuit, "w") as f:
        head = dict(n=L.n, **table, inputs=S.public, permutations=S.perms, digits=S.used["digits"])
        f.write(json.dumps(head)[:-1] + ', "steps": [\n' + ",\n".join(json.dumps(x) for x in steps) + "\n]}\n")


if __name__ == "__main__":
    n = int(sys.argv[4])
    rng = random.Random(1)
    S = load(*sys.argv[1:4], n)
    W = S.finish(rng)
    print(f"{sys.argv[2]}: n={n}", dict(S.kinds))
    print(f"  permutations {S.perms}/128, digits {S.used['digits']}/{S.L.digit_rows * BLOCKS}, glue cells {S.used['glue']} (+{S.next_glue - S.used['glue']} masks)/{len(S.L.glue)}, products {len(S.products)}, linear {len(S.linear)}")
    print("  constraints:", holds(S, W) or "all hold")
    ok, sent = argue(S, W, rng)
    print(f"  argument accepted: {ok}; {sent} field elements = {32 * sent} bytes")
    # tampering: change one cell at a time. Filler digits are free, and so is the inverse hint of a zero value.
    masks = {next(iter(m)) for m in S.mask}
    free = lambda c: c in masks or c[0] in S.L.pads or (c[0] < S.L.digit_rows and c[0] * BLOCKS + c[1] >= S.used["digits"])
    glue = [c for c in S.L.glue[:S.next_glue] if c in S.cells and not free(c)]
    glue += [(s, p) for p in range(S.levels) for s in (S.L.bits, *range(S.L.inp, S.L.inp + 4))]
    others = rng.sample([c for c in S.cells if c not in set(glue) and not free(c)], 300)
    missed = []
    for c in glue + others:
        i = S.L.index(*c); old = W[i]; W[i] = (old + 1) % P
        if holds(S, W) is None: missed.append(c)
        W[i] = old
    lines = open(sys.argv[2]).read().split("unconstrained func")[0].split("\n")
    assert circuit_accepts(lines, S.wit, S.pos)
    wrong = 0
    for c in missed:
        w = dict(S.wit); wrong += c not in S.names
        if c in S.names: w[S.names[c]] = (w[S.names[c]] + 1) % P; wrong += not circuit_accepts(lines, w, S.pos)
    print(f"  one-cell changes to {len(glue)} glue cells and {len(others)} others: {len(missed)} accepted, {wrong} of them rejected by the circuit itself")
    for c in rng.sample(glue, 2) + others[:2]:
        i = S.L.index(*c); old = W[i]; W[i] = (old + 1) % P
        print("  argument on a changed cell:", "ACCEPTED" if argue(S, W, rng)[0] else "rejected", holds(S, W)); W[i] = old
    if len(sys.argv) > 5: export(S, rng, *sys.argv[5:])
