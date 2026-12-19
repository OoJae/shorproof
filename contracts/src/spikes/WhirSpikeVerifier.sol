// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {WhirField} from "./WhirField.sol";

/// @title WhirOpening
/// @notice SPIKE ONLY, never wire into a pool, and not audited. The part of a hash-based proof that opens a
/// committed multilinear polynomial. WhirSpikeVerifier measures it alone (docs/spikes/WHIR.md), and
/// WhirCircuitVerifier adds a circuit's constraints (docs/spikes/CONSTRAINTS.md).
///
/// Written against the protocol of the WHIR reference implementation (github.com/WizardOfMenlo/whir,
/// commit 933192ec) in standard, non-zero-knowledge mode:
///
/// - Field: BN254's scalar field, the one our Noir circuits use.
/// - Hash: keccak256 for the Merkle trees, the grinding and the Fiat-Shamir transcript. The reference
///   defaults to a TurboSHAKE128 transcript; rust/whir-spike/sol-fixtures runs it over keccak256 instead,
///   through the transcript library's own digest bridge.
/// - Encoding: field elements are 32 little-endian bytes, as the reference writes them.
///
/// The proof has two parts. `narg` holds the messages that go through the transcript: Merkle roots,
/// sumcheck polynomials, out-of-domain answers, grinding nonces, and the final vector. `hints` holds the
/// opened rows and Merkle siblings, which the roots already bind.
///
/// Each code i is a 2^logDomain-row Merkle tree over 2^fold interleaved polynomials of 2^logMessage
/// coefficients. A round folds the claim with `fold` sumcheck steps, receives the next commitment, and ties
/// the two together at out-of-domain points and at `queries` random rows. The last code is sent in the clear.
///
/// The parameters are fixed at construction and nothing in a proof can change them, but the constructor does
/// not judge their security: they have to come from the reference's parameter derivation.
abstract contract WhirOpening is WhirField {
    /// 2^256 mod P.
    uint256 internal constant R =
        6350874878119819312338956282401532410528162663560392320966563075034087161851;
    /// A primitive 2^28-th root of unity (arkworks' TWO_ADIC_ROOT_OF_UNITY for BN254 Fr).
    uint256 internal constant ROOT28 =
        19103219067921713944291392827692070036145651957329286315305642004821462161904;
    uint256 internal constant NO_GRINDING = type(uint64).max;
    uint256 internal constant MAX_CODES = 7;

    // Byte-swap masks.
    uint256 internal constant M8 = 0x00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff00ff;
    uint256 internal constant M16 = 0x0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff0000ffff;
    uint256 internal constant M32 = 0x00000000ffffffff00000000ffffffff00000000ffffffff00000000ffffffff;
    uint256 internal constant M64 = 0x0000000000000000ffffffffffffffff0000000000000000ffffffffffffffff;

    error BadParameters();
    error Malformed();
    error NotInField();
    error Grinding();
    error MerkleRoot(uint256 code);
    error FinalVector();
    error FinalClaim();

    struct Code {
        uint8 logDomain;
        uint8 logMessage;
        uint8 fold;
        uint16 queries;
        uint8 ood;
        uint64 sumcheckPow;
        uint64 queryPow;
    }

    bytes32 internal immutable SESSION;
    uint256 internal immutable VARIABLES;
    uint256 internal immutable LAST;
    uint256 internal immutable C0;
    uint256 internal immutable C1;
    uint256 internal immutable C2;
    uint256 internal immutable C3;
    uint256 internal immutable C4;
    uint256 internal immutable C5;
    uint256 internal immutable C6;

    /// Verifier state. Positions into calldata and memory are byte offsets.
    struct S {
        uint256 cv; // transcript chaining value
        uint256 buf; // transcript buffer: 136-byte block, chaining value, data
        uint256 squeezed; // where squeezed bytes are written
        uint256 mark; // narg read but not absorbed yet starts here
        uint256 np; // next narg byte
        uint256 hp; // next hints byte
        uint256 sum; // the running claim
        uint256 r; // folding challenges, one word each
        uint256 nr; // how many so far
        uint256 groups; // per round: points, count, batching challenge
        uint256 root; // commitment being opened
        uint256 weights; // what _queries combines a row's elements with
        uint256 xs; // where _queries writes the rows' points
        uint256 ys; // and their weighted sums
    }

    constructor(bytes32 session, Code[] memory codes) {
        uint256 len = codes.length;
        if (len == 0 || len > MAX_CODES) revert BadParameters();
        uint256[MAX_CODES] memory w;
        for (uint256 i; i < len; ++i) {
            Code memory c = codes[i];
            bool last = i + 1 == len;
            if (c.queries == 0 || c.logDomain > 24 || c.logDomain <= c.logMessage || c.logMessage == 0) {
                revert BadParameters();
            }
            // The limits on queries and ood keep every squeeze inside its buffer.
            if (c.queries > 512 || c.ood > 32 || c.fold > 8) revert BadParameters();
            if (last ? c.fold != 0 : (c.fold == 0 || c.ood == 0)) revert BadParameters();
            if (!last && c.logMessage != codes[i + 1].logMessage + codes[i + 1].fold) revert BadParameters();
            w[i] = uint256(c.logDomain) | uint256(c.logMessage) << 8 | uint256(c.fold) << 16
                | uint256(c.queries) << 24 | uint256(c.ood) << 40 | uint256(c.sumcheckPow) << 64
                | uint256(c.queryPow) << 128;
        }
        SESSION = session;
        VARIABLES = uint256(codes[0].logMessage) + codes[0].fold;
        LAST = len - 1;
        (C0, C1, C2, C3, C4, C5, C6) = (w[0], w[1], w[2], w[3], w[4], w[5], w[6]);
    }

    /// Verify the opening of the commitment narg starts with, for the claim in s.sum. What's left is for the
    /// caller to check: s.sum = vector * form, where `form` is the claimed linear form at the challenges s.r plus
    /// _queryForms(s). Like the reference, this refuses vector = 0.
    function _open(S memory s, bytes calldata narg, bytes calldata hints)
        internal
        view
        returns (uint256 vector)
    {
        uint256 root;
        assembly {
            root := calldataload(narg.offset)
            mstore(add(s, 0xa0), hints.offset) // s.hp
        }
        s.root = root;
        for (uint256 i; i < LAST; ++i) {
            _round(s, i);
        }
        vector = _last(s);
        if (s.np != _end(narg) || s.hp != _end(hints)) revert Malformed();
        if (vector == 0) revert FinalClaim();
    }

    function _end(bytes calldata b) internal pure returns (uint256 e) {
        assembly {
            e := add(b.offset, b.length)
        }
    }

    function _code(uint256 i) internal view returns (uint256) {
        if (i < 3) return i == 0 ? C0 : i == 1 ? C1 : C2;
        if (i < 5) return i == 3 ? C3 : C4;
        return i == 5 ? C5 : C6;
    }

    function _alloc(uint256 words) internal pure returns (uint256 ptr) {
        assembly {
            ptr := mload(0x40)
            mstore(0x40, add(ptr, shl(5, words)))
        }
    }

    // ---------------------------------------------------------------- rounds

    /// Set the state up to read narg after the commitment. `words` is the room the transcript buffer needs for
    /// data that isn't in narg.
    function _start(S memory s, bytes calldata narg, uint256 words) internal view {
        s.buf = _alloc(6 + narg.length / 32 + words);
        s.squeezed = _alloc(64);
        s.r = _alloc(VARIABLES);
        s.groups = _alloc(3 * LAST + 1);
        uint256 off;
        assembly {
            off := narg.offset
            // Whatever _alloc handed out may be dirty; the transcript block must be zero.
            calldatacopy(mload(add(s, 0x20)), calldatasize(), 136)
        }
        s.np = off + 32;
        s.mark = off + 32;
    }

    function _round(S memory s, uint256 i) internal view {
        uint256 c = _code(i);
        {
            uint256 k = (c >> 16) & 0xff;
            _sumcheck(s, k, uint64(c >> 64));
            s.weights = _weights(s.r + 32 * (s.nr - k), k);
        }

        // The next commitment, then its values at random points outside the domain.
        uint256 next = _word(s);
        uint256 ood = (c >> 40) & 0xff;
        uint256 count = ood + ((c >> 24) & 0xffff);
        uint256 xs = _alloc(count);
        uint256 ys = _alloc(count);
        _squeeze(s, 64 * ood);
        for (uint256 t; t < ood; ++t) {
            _store(xs, t, _challenge(s.squeezed + 64 * t));
            _store(ys, t, _element(s));
        }

        // Ties both commitments together at random rows of the current one.
        s.xs = xs + 32 * ood;
        s.ys = ys + 32 * ood;
        uint256 gamma = _queries(s, i, c, true);
        s.sum = addmod(s.sum, _batch(ys, count, gamma), P);
        s.root = next;
        uint256 g = s.groups + 96 * i;
        assembly {
            mstore(g, xs)
            mstore(add(g, 32), count)
            mstore(add(g, 64), gamma)
        }
    }

    /// The last code's vector comes in the clear. Compare it with the commitment at random rows, then reduce
    /// the claim to its multilinear extension at the remaining challenges, which is returned.
    function _last(S memory s) internal view returns (uint256) {
        uint256 c = _code(LAST);
        uint256 m = (c >> 8) & 0xff;
        uint256 size = 1 << m;
        uint256 q = (c >> 24) & 0xffff;
        uint256 v = _alloc(size);
        for (uint256 j; j < size; ++j) {
            _store(v, j, _element(s));
        }
        uint256 xs = s.xs = _alloc(q);
        uint256 ys = s.ys = _alloc(q);
        _store(s.weights = _alloc(1), 0, 1);
        _queries(s, LAST, c, false);
        bool ok = true;
        assembly {
            let top := add(v, shl(5, sub(size, 1)))
            for { let j := 0 } lt(j, q) { j := add(j, 1) } {
                let x := mload(add(xs, shl(5, j)))
                let acc := mload(top)
                for { let p := sub(top, 32) } iszero(lt(p, v)) { p := sub(p, 32) } {
                    acc := addmod(mulmod(acc, x, P), mload(p), P)
                }
                ok := and(ok, eq(acc, mload(add(ys, shl(5, j)))))
            }
        }
        if (!ok) revert FinalVector();
        _sumcheck(s, m, uint64(c >> 64));
        return _fold(v, size, s.r + 32 * (s.nr - m));
    }

    /// `rounds` steps of quadratic sumcheck. Each sends h(0) and the leading coefficient of h; the middle one
    /// follows from h(0) + h(1) = sum.
    function _sumcheck(S memory s, uint256 rounds, uint256 pow) internal pure {
        uint256 sum = s.sum;
        for (uint256 j; j < rounds; ++j) {
            uint256 a = _element(s);
            uint256 b = _element(s);
            _grind(s, pow);
            _squeeze(s, 64);
            uint256 r = _challenge(s.squeezed);
            assembly {
                // sum - 2a - b, then a + r (middle + r b).
                let mid := addmod(sum, sub(P, addmod(addmod(a, a, P), b, P)), P)
                sum := addmod(a, mulmod(r, addmod(mid, mulmod(r, b, P), P), P), P)
            }
            _store(s.r, s.nr, r);
            s.nr += 1;
        }
        s.sum = sum;
    }

    // ---------------------------------------------------------------- transcript

    // The sponge is spongefish 0.9's `Hash<Keccak256>`. With B(d) a 136-byte block ending in the byte d:
    //   absorbing data, then squeezing:  cv' = keccak(keccak(B(0) | cv | data))
    //   the i-th squeezed word:          keccak(B(1) | cv' | be64(i))
    //   after n squeezed bytes:          cv'' = keccak(B(2) | cv' | be64(n))

    /// Absorb everything read from narg since the last call, then squeeze n bytes to s.squeezed.
    function _squeeze(S memory s, uint256 n) internal pure {
        uint256 from = s.mark;
        uint256 len = s.np - from;
        uint256 to = s.buf + 168;
        assembly {
            calldatacopy(to, from, len)
        }
        s.mark = s.np;
        _hash(s, len, n);
    }

    /// The same, for `len` bytes of data already in the buffer.
    function _hash(S memory s, uint256 len, uint256 n) internal pure {
        assembly {
            let b := mload(add(s, 0x20))
            let out := mload(add(s, 0x40))
            mstore8(add(b, 135), 0)
            mstore(add(b, 136), mload(s))
            mstore(0, keccak256(b, add(168, len)))
            mstore(add(b, 136), keccak256(0, 32))
            mstore8(add(b, 135), 1)
            for { let i := 0 } lt(shl(5, i), n) { i := add(i, 1) } {
                mstore(add(b, 168), shl(192, i))
                mstore(add(out, shl(5, i)), keccak256(b, 176))
            }
            mstore8(add(b, 135), 2)
            mstore(add(b, 168), shl(192, n))
            mstore(s, keccak256(b, 176))
        }
    }

    /// A nonce passes when keccak(challenge | nonce | zeros), read as a little-endian u64, is below the limit.
    function _grind(S memory s, uint256 limit) internal pure {
        if (limit == NO_GRINDING) return;
        _squeeze(s, 32);
        uint256 off = s.np;
        uint256 challenge = s.squeezed;
        uint256 h;
        assembly {
            mstore(0, mload(challenge))
            mstore(32, shl(192, shr(192, calldataload(off))))
            h := keccak256(0, 64)
        }
        s.np = off + 8;
        if (_swap(h) & type(uint64).max >= limit) revert Grinding();
    }

    /// 64 squeezed bytes, read as a little-endian integer, reduced mod P.
    function _challenge(uint256 ptr) internal pure returns (uint256) {
        uint256 lo;
        uint256 hi;
        assembly {
            lo := mload(ptr)
            hi := mload(add(ptr, 32))
        }
        return addmod(_swap(lo), mulmod(_swap(hi), R, P), P);
    }

    function _word(S memory s) internal pure returns (uint256 w) {
        uint256 off = s.np;
        assembly {
            w := calldataload(off)
        }
        s.np = off + 32;
    }

    function _element(S memory s) internal pure returns (uint256 x) {
        x = _swap(_word(s));
        if (x >= P) revert NotInField();
    }

    function _store(uint256 base, uint256 i, uint256 x) internal pure {
        assembly {
            mstore(add(base, shl(5, i)), x)
        }
    }

    function _swap(uint256 x) internal pure returns (uint256) {
        x = ((x >> 8) & M8) | ((x & M8) << 8);
        x = ((x >> 16) & M16) | ((x & M16) << 16);
        x = ((x >> 32) & M32) | ((x & M32) << 32);
        x = ((x >> 64) & M64) | ((x & M64) << 64);
        return (x >> 128) | (x << 128);
    }

    function _le64(uint256 x) internal pure returns (bytes8) {
        return bytes8(uint64(_swap(x) >> 192));
    }

    // ---------------------------------------------------------------- queries

    /// Grind, draw rows of code i, check them against s.root, and write each row's point to s.xs and its
    /// weighted sum to s.ys. `batch` also draws the challenge that combines them, from the same squeeze.
    function _queries(S memory s, uint256 i, uint256 c, bool batch) internal pure returns (uint256 gamma) {
        _grind(s, uint64(c >> 128));
        uint256 q = (c >> 24) & 0xffff;
        uint256 width = ((c & 0xff) + 7) / 8;
        _squeeze(s, q * width + (batch ? 64 : 0));
        if (batch) gamma = _challenge(s.squeezed + q * width);
        uint256 keys = _alloc(q + 1);
        uint256 hashes = _alloc(2 * q);
        _points(c, s.squeezed, q, keys, s.xs);
        _rows(s, 1 << ((c >> 16) & 0xff), q, hashes + 32 * q);
        q = _sort(i, keys, hashes, q);
        if (_merkle(s, keys, hashes, q, c & 0xff) != s.root) revert MerkleRoot(i);
    }

    /// Row numbers, big-endian in `width` bytes each, and their points. Row number u·2^logMessage + v sits at
    /// g^(u + v·2^(logDomain - logMessage)): the exponent is the row number's bits, rotated. The powers come
    /// from one 16-entry table per 4 bits. keys[j] = row number << 16 | j.
    function _points(uint256 c, uint256 from, uint256 q, uint256 keys, uint256 xs) internal pure {
        uint256 tables = _alloc(16 * 6);
        assembly {
            let logD := and(c, 0xff)
            let logM := and(shr(8, c), 0xff)
            {
                let g := ROOT28
                for { let j := logD } lt(j, 28) { j := add(j, 1) } { g := mulmod(g, g, P) }
                // Exponent bit e is row-number bit e - (logD - logM), mod logD. Entry 2^b of table t is the
                // power for row-number bit 4t + b.
                for { let e := 0 } lt(e, logD) { e := add(e, 1) } {
                    let bit := mod(add(e, logM), logD)
                    mstore(add(add(tables, shl(9, shr(2, bit))), shl(5, shl(and(bit, 3), 1))), g)
                    g := mulmod(g, g, P)
                }
            }
            for { let t := 0 } lt(shl(2, t), logD) { t := add(t, 1) } {
                let tab := add(tables, shl(9, t))
                mstore(tab, 1)
                for { let b := 32 } lt(b, 512) { b := shl(1, b) } {
                    let p := mload(add(tab, b))
                    for { let e := 32 } lt(e, b) { e := add(e, 32) } {
                        mstore(add(tab, add(b, e)), mulmod(mload(add(tab, e)), p, P))
                    }
                }
            }
            let width := shr(3, add(logD, 7))
            let shift := sub(256, shl(3, width))
            let mask := sub(shl(logD, 1), 1)
            for { let j := 0 } lt(j, q) { j := add(j, 1) } {
                let row := and(shr(shift, mload(from)), mask)
                from := add(from, width)
                mstore(add(keys, shl(5, j)), or(shl(16, row), j))
                let x := mload(add(tables, shl(5, and(row, 15))))
                let tab := tables
                for { row := shr(4, row) } row { row := shr(4, row) } {
                    tab := add(tab, 512)
                    x := mulmod(x, mload(add(tab, shl(5, and(row, 15)))), P)
                }
                mstore(add(xs, shl(5, j)), x)
            }
        }
    }

    /// Hash each opened row into its leaf and take its weighted sum.
    function _rows(S memory s, uint256 cols, uint256 q, uint256 leaves) internal pure {
        uint256 weights = s.weights;
        uint256 ys = s.ys;
        uint256 buf = _alloc(cols);
        uint256 off = s.hp;
        bool ok = true;
        assembly {
            let len := shl(5, cols)
            for { let end := add(ys, shl(5, q)) } lt(ys, end) { ys := add(ys, 32) } {
                calldatacopy(buf, off, len)
                mstore(leaves, keccak256(buf, len))
                leaves := add(leaves, 32)
                off := add(off, len)
                let acc := 0
                for { let e := 0 } lt(e, len) { e := add(e, 32) } {
                    let x := mload(add(buf, e))
                    x := or(and(shr(8, x), M8), shl(8, and(x, M8)))
                    x := or(and(shr(16, x), M16), shl(16, and(x, M16)))
                    x := or(and(shr(32, x), M32), shl(32, and(x, M32)))
                    x := or(and(shr(64, x), M64), shl(64, and(x, M64)))
                    x := or(shr(128, x), shl(128, x))
                    ok := and(ok, lt(x, P))
                    acc := addmod(acc, mulmod(x, mload(add(weights, e)), P), P)
                }
                mstore(ys, acc)
            }
        }
        s.hp = off;
        if (!ok) revert NotInField();
    }

    /// Sort the queries by row number and drop repeats, which must agree. On return keys holds row numbers
    /// and hashes their leaves (read from hashes + 32 q, in query order). Returns how many are left.
    function _sort(uint256 i, uint256 keys, uint256 hashes, uint256 q) internal pure returns (uint256 n) {
        bool ok = true;
        assembly {
            let end := add(keys, shl(5, q))
            for { let p := add(keys, 32) } lt(p, end) { p := add(p, 32) } {
                // Binary insertion: everything before p is in order.
                let key := mload(p)
                let lo := keys
                for { let hi := p } lt(lo, hi) {} {
                    let mid := add(lo, shl(5, shr(6, sub(hi, lo))))
                    switch lt(mload(mid), key)
                    case 1 { lo := add(mid, 32) }
                    default { hi := mid }
                }
                mcopy(add(lo, 32), lo, sub(p, lo))
                mstore(lo, key)
            }
            let leaves := add(hashes, shl(5, q))
            let last := not(0)
            for { let p := keys } lt(p, end) { p := add(p, 32) } {
                let key := mload(p)
                let leaf := mload(add(leaves, shl(5, and(key, 0xffff))))
                key := shr(16, key)
                switch eq(key, last)
                case 1 { ok := and(ok, eq(leaf, mload(add(hashes, shl(5, sub(n, 1)))))) }
                default {
                    mstore(add(keys, shl(5, n)), key)
                    mstore(add(hashes, shl(5, n)), leaf)
                    n := add(n, 1)
                    last := key
                }
            }
        }
        if (!ok) revert MerkleRoot(i);
    }

    /// The root above n distinct, sorted leaves. Missing siblings come from hints, level by level from the
    /// leaves up and left to right. keys needs room for one more word, which ends the list.
    function _merkle(S memory s, uint256 keys, uint256 hashes, uint256 n, uint256 depth)
        internal
        pure
        returns (uint256 root)
    {
        uint256 off = s.hp;
        assembly {
            let sentinel := not(0)
            for {} depth { depth := sub(depth, 1) } {
                mstore(add(keys, shl(5, n)), sentinel)
                let from := 0
                let to := 0
                for { let end := shl(5, n) } lt(from, end) {} {
                    let key := mload(add(keys, from))
                    let side := shl(5, and(key, 1))
                    mstore(side, mload(add(hashes, from)))
                    from := add(from, 32)
                    switch eq(mload(add(keys, from)), xor(key, 1))
                    case 1 {
                        mstore(32, mload(add(hashes, from)))
                        from := add(from, 32)
                    }
                    default {
                        mstore(xor(side, 32), calldataload(off))
                        off := add(off, 32)
                    }
                    mstore(add(keys, to), shr(1, key))
                    mstore(add(hashes, to), keccak256(0, 64))
                    to := add(to, 32)
                }
                n := shr(5, to)
            }
            root := mload(hashes)
        }
        s.hp = off;
    }

    // ---------------------------------------------------------------- algebra

    /// Σ gamma^(j+1) ys[j].
    function _batch(uint256 ys, uint256 n, uint256 gamma) internal pure returns (uint256 acc) {
        assembly {
            for { let p := add(ys, shl(5, n)) } gt(p, ys) {} {
                p := sub(p, 32)
                acc := mulmod(addmod(acc, mload(p), P), gamma, P)
            }
        }
    }

    /// The multilinear extension of v at r, first coordinate most significant. Overwrites v.
    function _fold(uint256 v, uint256 size, uint256 r) internal pure returns (uint256 x) {
        assembly {
            for { let half := shl(4, size) } gt(half, 31) { half := shr(1, half) } {
                let c := mload(r)
                r := add(r, 32)
                for { let p := v } lt(p, add(v, half)) { p := add(p, 32) } {
                    let lo := mload(p)
                    let d := addmod(mload(add(p, half)), sub(P, lo), P)
                    mstore(p, addmod(lo, mulmod(d, c, P), P))
                }
            }
            x := mload(v)
        }
    }

    /// What the out-of-domain and row checks added to the form, at the folding challenges. A check at x adds
    /// (1, x, x², ...) over the coefficients left at that round, which is Π (1 - r_j + r_j x^(2^i)) with the
    /// last challenge at i = 0.
    function _queryForms(S memory s) internal view returns (uint256 total) {
        uint256 n = VARIABLES;
        uint256 r = s.r;
        uint256 from = r;
        for (uint256 i; i < LAST; ++i) {
            uint256 g = s.groups + 96 * i;
            from += 32 * ((_code(i) >> 16) & 0xff);
            assembly {
                let xs := mload(g)
                let gamma := mload(add(g, 64))
                let acc := 0
                for { let p := add(xs, shl(5, mload(add(g, 32)))) } gt(p, xs) {} {
                    p := sub(p, 32)
                    let x := mload(p)
                    let t := 1
                    for { let j := add(r, shl(5, n)) } gt(j, from) {} {
                        j := sub(j, 32)
                        // 1 + r (x - 1)
                        t := mulmod(t, addmod(1, mulmod(mload(j), add(x, sub(P, 1)), P), P), P)
                        x := mulmod(x, x, P)
                    }
                    acc := mulmod(addmod(acc, t, P), gamma, P)
                }
                total := addmod(total, acc, P)
            }
        }
    }
}

/// @title WhirSpikeVerifier
/// @notice SPIKE ONLY, never wire into a pool. It verifies WHIR openings of a committed multilinear
/// polynomial at one point, to measure what a hash-based commitment opening costs on Robinhood Chain
/// (docs/spikes/WHIR.md). There is no constraint system here, and it has not been audited.
contract WhirSpikeVerifier is WhirOpening {
    constructor(bytes32 session, Code[] memory codes) WhirOpening(session, codes) {}

    /// @notice Reverts unless the proof shows that the polynomial behind `commitment` evaluates to `value`
    /// at `point` (coordinates most significant first).
    /// @return commitment the Merkle root the proof opens, its first 32 bytes. Callers must compare it with
    /// the one they expect.
    function verify(uint256[] calldata point, uint256 value, bytes calldata narg, bytes calldata hints)
        external
        view
        returns (bytes32 commitment)
    {
        if (point.length != VARIABLES || narg.length < 32) revert Malformed();
        S memory s;
        _begin(s, point, value, narg);
        uint256 vector = _open(s, narg, hints);
        uint256 form = addmod(_eq(point, s.r), _queryForms(s), P);
        if (mulmod(vector, form, P) != s.sum) revert FinalClaim();
        commitment = bytes32(narg[:32]);
    }

    /// Absorb the session, the commitment and the claim, and draw the challenge that would combine several
    /// claims. With a single claim its weight is 1, so only the draw matters.
    function _begin(S memory s, uint256[] calldata point, uint256 value, bytes calldata narg) internal view {
        uint256 n = point.length;
        _start(s, narg, 6 + n);
        s.sum = value;
        bytes memory head = abi.encodePacked(
            SESSION,
            bytes4(0), // length of the (empty) instance
            bytes32(narg[:32]),
            _le64(1), // number of linear forms
            _le64(8 + 26 + 8 + 32 * n), // encoded length of the form
            _le64(26),
            "whir/multilinear-extension",
            _le64(n)
        );
        uint256 at = s.buf + 168;
        uint256 start = at;
        assembly {
            mcopy(at, add(head, 32), mload(head))
            at := add(at, mload(head))
        }
        if (value >= P) revert NotInField();
        for (uint256 i; i < n; ++i) {
            uint256 x = point[i];
            if (x >= P) revert NotInField();
            x = _swap(x);
            assembly {
                mstore(at, x)
                at := add(at, 32)
            }
        }
        bytes8 one = _le64(1); // number of evaluations
        value = _swap(value);
        assembly {
            mstore(at, one)
            mstore(add(at, 8), value)
            at := add(at, 40)
        }
        _hash(s, at - start, 64);
    }

    /// Π (z_j r_j + (1 - z_j)(1 - r_j)), the claimed form at the folding challenges.
    function _eq(uint256[] calldata z, uint256 r) internal pure returns (uint256 acc) {
        acc = 1;
        assembly {
            for { let j := 0 } lt(j, z.length) { j := add(j, 1) } {
                let a := calldataload(add(z.offset, shl(5, j)))
                let b := mload(add(r, shl(5, j)))
                // 1 - a - b + 2ab
                let ab := mulmod(a, b, P)
                let t := addmod(addmod(ab, ab, P), addmod(1, sub(P, addmod(a, b, P)), P), P)
                acc := mulmod(acc, t, P)
            }
        }
    }
}
