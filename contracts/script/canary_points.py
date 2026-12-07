#!/usr/bin/env python3
"""Off-chain derivations for the Shor Bounty canaries (contracts/src/emergency/Canaries.sol).

Standard library only (Keccak-f[1600] is implemented below from FIPS 202), so anyone can rerun
it and diff the output against the constants hard-coded in Canaries.sol.

  python3 script/canary_points.py secp          # the secp256k1 nothing-up-my-sleeve point P
  python3 script/canary_points.py srs           # sanity-check the BN254 G2 points in the verifier
  python3 script/canary_points.py g2 <tau>      # [tau]_2 in EIP-197 order (fake-SRS test vectors)

secp256k1 derivation (try-and-increment hash-to-curve; nobody knows log_G(P)):
  for counter = 0, 1, 2, ...:
      x = uint256(keccak256(TAG || uint256_be32(counter))) mod p
      if x^3 + 7 is a square mod p: y = sqrt(x^3 + 7) with EVEN parity; stop
  CANARY_ADDR = address(keccak256(x_be32 || y_be32))   (the Ethereum address of P)
TAG is the 29 ASCII bytes "Shorproof secp256k1 canary v1" (no length prefix, no terminator),
i.e. exactly Solidity's abi.encodePacked(TAG, uint256(counter)).

UNAUDITED. Testnet tooling.
"""

import sys

# ----------------------------------------------------------------------------- keccak256

def _keccak_round_constants():
    # FIPS 202, Algorithm 5 (rc) and 6 (iota): RC[ir] = sum_j rc(j + 7*ir) << (2^j - 1)
    def rc(t):
        if t % 255 == 0:
            return 1
        r = [1, 0, 0, 0, 0, 0, 0, 0]
        for _ in range(t % 255):
            r = [0] + r
            r[0] ^= r[8]
            r[4] ^= r[8]
            r[5] ^= r[8]
            r[6] ^= r[8]
            r = r[:8]
        return r[0]

    out = []
    for ir in range(24):
        c = 0
        for j in range(7):
            if rc(j + 7 * ir):
                c |= 1 << ((1 << j) - 1)
        out.append(c)
    return out


def _keccak_rotations():
    # FIPS 202, Algorithm 2 (rho): offsets walk (x, y) <- (y, 2x + 3y) starting at (1, 0)
    rot = [[0] * 5 for _ in range(5)]
    x, y = 1, 0
    for t in range(24):
        rot[x][y] = ((t + 1) * (t + 2) // 2) % 64
        x, y = y, (2 * x + 3 * y) % 5
    return rot


_RC = _keccak_round_constants()
_ROT = _keccak_rotations()
_M64 = (1 << 64) - 1


def _rol(v, n):
    n %= 64
    return ((v << n) | (v >> (64 - n))) & _M64 if n else v


def _keccak_f(a):
    # a[x][y], lanes of 64 bits
    for rc in _RC:
        c = [a[x][0] ^ a[x][1] ^ a[x][2] ^ a[x][3] ^ a[x][4] for x in range(5)]
        d = [c[(x - 1) % 5] ^ _rol(c[(x + 1) % 5], 1) for x in range(5)]
        a = [[a[x][y] ^ d[x] for y in range(5)] for x in range(5)]
        b = [[0] * 5 for _ in range(5)]
        for x in range(5):
            for y in range(5):
                b[y][(2 * x + 3 * y) % 5] = _rol(a[x][y], _ROT[x][y])
        a = [[b[x][y] ^ ((~b[(x + 1) % 5][y]) & b[(x + 2) % 5][y]) for y in range(5)] for x in range(5)]
        a[0][0] ^= rc
    return a


def keccak256(data: bytes) -> bytes:
    rate = 136  # 1088-bit rate, 512-bit capacity
    msg = bytearray(data)
    msg.append(0x01)  # original Keccak padding (not SHA3's 0x06)
    while len(msg) % rate:
        msg.append(0)
    msg[-1] |= 0x80
    a = [[0] * 5 for _ in range(5)]
    for off in range(0, len(msg), rate):
        block = msg[off:off + rate]
        for i in range(rate // 8):
            x, y = i % 5, i // 5
            a[x][y] ^= int.from_bytes(block[8 * i:8 * i + 8], "little")
        a = _keccak_f(a)
    out = b"".join(a[i % 5][i // 5].to_bytes(8, "little") for i in range(4))
    return out


assert keccak256(b"").hex() == "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"
assert keccak256(b"abc").hex() == "4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45"

# ----------------------------------------------------------------------------- secp256k1

SECP_P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F
SECP_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
SECP_GX = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798
SECP_GY = 0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8
TAG = b"Shorproof secp256k1 canary v1"


def secp_canary():
    assert SECP_P % 4 == 3  # sqrt(a) = a^((p+1)/4)
    counter = 0
    while True:
        x = int.from_bytes(keccak256(TAG + counter.to_bytes(32, "big")), "big") % SECP_P
        rhs = (pow(x, 3, SECP_P) + 7) % SECP_P
        y = pow(rhs, (SECP_P + 1) // 4, SECP_P)
        if y * y % SECP_P == rhs:
            if y & 1:
                y = SECP_P - y
            addr = keccak256(x.to_bytes(32, "big") + y.to_bytes(32, "big"))[12:]
            return counter, x, y, "0x" + addr.hex()
        counter += 1


def to_checksum(addr: str) -> str:
    a = addr[2:].lower()
    h = keccak256(a.encode()).hex()
    return "0x" + "".join(c.upper() if c.isalpha() and int(h[i], 16) >= 8 else c for i, c in enumerate(a))

# ----------------------------------------------------------------------------- BN254 G2

BN_Q = 0x30644E72E131A029B85045B68181585D97816A916871CA8D3C208C16D87CFD47  # base field
BN_R = 0x30644E72E131A029B85045B68181585D2833E84879B9709143E1F593F0000001  # group order


class Fq2:
    """a + b*i with i^2 = -1."""

    __slots__ = ("a", "b")

    def __init__(self, a, b):
        self.a, self.b = a % BN_Q, b % BN_Q

    def __add__(self, o):
        return Fq2(self.a + o.a, self.b + o.b)

    def __sub__(self, o):
        return Fq2(self.a - o.a, self.b - o.b)

    def __mul__(self, o):
        if isinstance(o, int):
            return Fq2(self.a * o, self.b * o)
        return Fq2(self.a * o.a - self.b * o.b, self.a * o.b + self.b * o.a)

    def inv(self):
        d = pow(self.a * self.a + self.b * self.b, BN_Q - 2, BN_Q)
        return Fq2(self.a * d, -self.b * d)

    def __eq__(self, o):
        return self.a == o.a and self.b == o.b

    def is_zero(self):
        return self.a == 0 and self.b == 0


B2 = Fq2(3, 0) * Fq2(9, 1).inv()  # twist: y^2 = x^3 + 3/(9+i)
G2 = (
    Fq2(0x1800DEEF121F1E76426A00665E5C4479674322D4F75EDADD46DEBD5CD992F6ED,
        0x198E9393920D483A7260BFB731FB5D25F1AA493335A9E71297E485B7AEF312C2),
    Fq2(0x12C85EA5DB8C6DEB4AAB71808DCB408FE3D1E7690C43D37B4CE6CC0166FA7DAA,
        0x090689D0585FF075EC9E99AD690C3395BC4B313370B38EF355ACDADCD122975B),
)
# The second G2 point of the generated JoinsplitVerifier's final pairing (`G2 point from VK`).
SRS_X2 = (
    Fq2(0x0118C4D5B837BCC2BC89B5B398B5974E9F5944073B32078B7E231FEC938883B0,
        0x260E01B251F6F1C7E7FF4E580791DEE8EA51D87A358E038B4EFE30FAC09383C1),
    Fq2(0x22FEBDA3C0C0632A56475B4214E5615E11E6DD3F96E6CEA2854A87D4DACC5E55,
        0x04FC6369F7110FE3D25156C1BB9A72859CF2A04641F99BA4EE413C80DA6A5FE4),
)


def on_twist(p):
    x, y = p
    return y * y == x * x * x + B2


def g2_add(p, q):
    if p is None:
        return q
    if q is None:
        return p
    (x1, y1), (x2, y2) = p, q
    if x1 == x2:
        if (y1 + y2).is_zero():
            return None
        lam = (x1 * x1 * 3) * (y1 * 2).inv()
    else:
        lam = (y2 - y1) * (x2 - x1).inv()
    x3 = lam * lam - x1 - x2
    return (x3, lam * (x1 - x3) - y1)


def g2_mul(p, k):
    acc = None
    while k:
        if k & 1:
            acc = g2_add(acc, p)
        p = g2_add(p, p)
        k >>= 1
    return acc


def eip197(p):
    """G2 point as the 4 words the pairing precompile wants: x.imag, x.real, y.imag, y.real."""
    x, y = p
    return [x.b, x.a, y.b, y.a]


def main(argv):
    cmd = argv[1] if len(argv) > 1 else "secp"
    if cmd == "secp":
        counter, x, y, addr = secp_canary()
        print(f"tag         = {TAG.decode()!r} ({len(TAG)} bytes)")
        print(f"counter     = {counter}")
        print(f"P.x         = 0x{x:064x}")
        print(f"P.y         = 0x{y:064x}  (even)")
        print(f"CANARY_ADDR = {to_checksum(addr)}")
    elif cmd == "srs":
        assert on_twist(G2), "G2 generator not on the twist"
        assert g2_mul(G2, BN_R) is None, "G2 generator not of order r"
        assert on_twist(SRS_X2), "SRS [x]_2 not on the twist"
        assert g2_mul(SRS_X2, BN_R) is None, "SRS [x]_2 not in the order-r subgroup"
        print("G2 generator and the verifier's SRS [x]_2 are on the twist and in the order-r subgroup")
        print("SRS [x]_2 (EIP-197 order):", ", ".join(f"0x{w:064x}" for w in eip197(SRS_X2)))
    elif cmd == "g2":
        tau = int(argv[2], 0) % BN_R
        assert tau != 0
        p = g2_mul(G2, tau)
        assert on_twist(p)
        print(f"tau = 0x{tau:064x}")
        print("[tau]_2 (EIP-197 order):")
        for w in eip197(p):
            print(f"  0x{w:064x}")
    else:
        print(__doc__)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
