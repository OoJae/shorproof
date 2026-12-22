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
/// - Transcript: keccak256. The reference defaults to TurboSHAKE128; rust/whir-spike/sol-fixtures runs it over
///   keccak256 instead, through the transcript library's own digest bridge.
/// - Merkle trees and grinding: EvmKeccak, a hash engine rust/whir-spike/sol-fixtures adds to the reference. It is
///   keccak256 with every 32-byte word of its input reversed, and its digest reversed. Held reversed, a leaf is
///   keccak256 of its row as big-endian words and a node keccak256 of its two children, so nothing opened needs
///   reversing here.
/// - Encoding: field elements in narg are 32 little-endian bytes, as the reference writes them. The hints are the
///   reference's with every word reversed: rows of big-endian elements, and siblings as this contract holds them.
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
    /// The query points' tables (see _points), computed here and kept as a contract's code.
    address internal immutable POINTS;
    /// Where code i's tables start in that code, after its first byte: 16 bits each.
    uint256 internal immutable POINTS_AT;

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

        uint256 size;
        uint256 at;
        for (uint256 i; i < len; ++i) {
            at |= size << (16 * i);
            size += 512 * ((uint256(codes[i].logDomain) + 3) / 4);
        }
        bytes memory blob = new bytes(size);
        for (uint256 i; i < len; ++i) {
            uint256 to;
            assembly { to := add(add(blob, 32), and(shr(shl(4, i), at), 0xffff)) }
            _tables(codes[i].logDomain, codes[i].logMessage, to);
        }
        POINTS = _deployData(blob);
        POINTS_AT = at;
    }

    /// For each 4 bits of a code's row numbers, the 16 powers of its generator they can stand for (see _points).
    function _tables(uint256 logD, uint256 logM, uint256 tables) internal pure {
        assembly {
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
        }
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
        uint256 xs = s.xs = _alloc(q + 1);
        uint256 ys = s.ys = _alloc(q + 1);
        _store(s.weights = _alloc(1), 0, 1);
        _queries(s, LAST, c, false);
        if (!_matches(v, size, xs, ys, q)) revert FinalVector();
        _sumcheck(s, m, uint64(c >> 64));
        return _fold(v, size, s.r + 32 * (s.nr - m));
    }

    /// Whether the polynomial whose `size` coefficients are at v takes the values ys at the points xs. Two points at a
    /// time; xs and ys need one spare word.
    function _matches(uint256 v, uint256 size, uint256 xs, uint256 ys, uint256 q)
        internal
        pure
        returns (bool ok)
    {
        ok = true;
        assembly {
            let top := add(v, shl(5, sub(size, 1)))
            // Room for an odd one out: its partner repeats it.
            mstore(add(xs, shl(5, q)), mload(add(xs, shl(5, sub(q, 1)))))
            mstore(add(ys, shl(5, q)), mload(add(ys, shl(5, sub(q, 1)))))
            for { let j := 0 } lt(j, q) { j := add(j, 2) } {
                let x := mload(add(xs, shl(5, j)))
                let y := mload(add(xs, shl(5, add(j, 1))))
                let a := mload(top)
                let b := a
                for { let p := sub(top, 32) } iszero(lt(p, v)) { p := sub(p, 32) } {
                    let c := mload(p)
                    a := addmod(mulmod(a, x, P), c, P)
                    b := addmod(mulmod(b, y, P), c, P)
                }
                ok := and(ok, and(eq(a, mload(add(ys, shl(5, j)))), eq(b, mload(add(ys, shl(5, add(j, 1)))))))
            }
        }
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

    /// A nonce passes when the hash of challenge | nonce | zeros, read as a little-endian u64, is below the limit.
    /// The hash is EvmKeccak (see the contract's notes), so that is keccak(reversed challenge | nonce as a word),
    /// reversed: its low 64 bits.
    function _grind(S memory s, uint256 limit) internal pure {
        if (limit == NO_GRINDING) return;
        _squeeze(s, 32);
        uint256 off = s.np;
        uint256 challenge;
        uint256 nonce;
        assembly {
            challenge := mload(mload(add(s, 0x40)))
            nonce := shl(192, shr(192, calldataload(off)))
        }
        (challenge, nonce) = (_reverse(challenge), _reverse(nonce));
        uint256 h;
        assembly {
            mstore(0, challenge)
            mstore(32, nonce)
            h := keccak256(0, 64)
        }
        s.np = off + 8;
        if (h & type(uint64).max >= limit) revert Grinding();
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

    /// _swap for calls made a few times a proof. The compiler would copy all of _swap into each; through a pointer it
    /// cannot, which keeps the code short.
    function _reverse(uint256 x) internal pure returns (uint256) {
        function(uint256) internal pure returns (uint256) f = _swap;
        return f(x);
    }

    function _le64(uint256 x) internal pure returns (bytes8) {
        return bytes8(uint64(_reverse(x) >> 192));
    }

    // ---------------------------------------------------------------- queries

    /// Grind, draw rows of code i, check them against s.root, and write each row's point to s.xs and its
    /// weighted sum to s.ys. `batch` also draws the challenge that combines them, from the same squeeze.
    function _queries(S memory s, uint256 i, uint256 c, bool batch) internal view returns (uint256 gamma) {
        _grind(s, uint64(c >> 128));
        uint256 q = (c >> 24) & 0xffff;
        uint256 width = ((c & 0xff) + 7) / 8;
        _squeeze(s, q * width + (batch ? 64 : 0));
        if (batch) gamma = _challenge(s.squeezed + q * width);
        uint256 keys = _alloc(q);
        uint256 leaves = _alloc(q);
        uint256 pairs = _alloc(2 * q + 2);
        _points(c, i, s.squeezed, q, keys, s.xs);
        _rows(s, 1 << ((c >> 16) & 0xff), q, leaves);
        q = _sort(i, keys, leaves, pairs, q, c & 0xff);
        // The transcript holds the root as the reference writes it, which is reversed.
        if (_merkle(s, pairs, q, c & 0xff) != _reverse(s.root)) revert MerkleRoot(i);
    }

    /// Row numbers, big-endian in `width` bytes each, and their points. Row number u·2^logMessage + v sits at
    /// g^(u + v·2^(logDomain - logMessage)): the exponent is the row number's bits, rotated. The powers come
    /// from code i's tables, one per 4 bits. keys[j] = row number << 16 | j.
    function _points(uint256 c, uint256 i, uint256 from, uint256 q, uint256 keys, uint256 xs) internal view {
        uint256 n = ((c & 0xff) + 3) / 4;
        uint256 tables = _alloc(16 * n);
        address a = POINTS;
        uint256 at = (POINTS_AT >> (16 * i)) & 0xffff;
        assembly {
            extcodecopy(a, tables, add(1, at), shl(9, n))
            let logD := and(c, 0xff)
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

    /// Hash each opened row into its leaf and take its weighted sum. Rows are big-endian words.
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
                switch cols
                case 1 {
                    // Only the last code has rows of one, and _last gives them the weight 1.
                    acc := mload(buf)
                    ok := and(ok, lt(acc, P))
                }
                default {
                    // Four at a time, then two: each product is below P, so four of them sum within a word.
                    let e := 0
                    for {} lt(add(e, 96), len) { e := add(e, 128) } {
                        let a := add(buf, e)
                        let w := add(weights, e)
                        let x := mload(a)
                        let y := mload(add(a, 32))
                        let z := mload(add(a, 64))
                        let v := mload(add(a, 96))
                        ok := and(ok, and(and(lt(x, P), lt(y, P)), and(lt(z, P), lt(v, P))))
                        x := add(mulmod(x, mload(w), P), mulmod(y, mload(add(w, 32)), P))
                        x := add(x, add(mulmod(z, mload(add(w, 64)), P), mulmod(v, mload(add(w, 96)), P)))
                        acc := addmod(acc, x, P)
                    }
                    if lt(e, len) {
                        let x := mload(add(buf, e))
                        let y := mload(add(buf, add(e, 32)))
                        ok := and(ok, and(lt(x, P), lt(y, P)))
                        x := mulmod(x, mload(add(weights, e)), P)
                        acc := addmod(acc, add(x, mulmod(y, mload(add(weights, add(e, 32))), P)), P)
                    }
                }
                mstore(ys, acc)
            }
        }
        s.hp = off;
        if (!ok) revert NotInField();
    }

    /// Sort the queries by row number and drop repeats, which must agree. Writes (row number, leaf) pairs in order to
    /// `pairs`, taking the leaves from `leaves` in query order. Returns how many pairs there are.
    ///
    /// Rows are uniformly random, so each query goes straight to the slot its row's top bits pick, in a table with
    /// about as many slots as there are queries, and moves past larger ones there. The table stays in order (an
    /// ordered hash table with linear probing), so reading it off gives the sorted list. The q slots past the end
    /// catch what would otherwise wrap around.
    function _sort(uint256 i, uint256 keys, uint256 leaves, uint256 pairs, uint256 q, uint256 logD)
        internal
        pure
        returns (uint256 n)
    {
        uint256 bits = 1;
        while (1 << bits < q && bits < logD) ++bits;
        uint256 slots = (1 << bits) + q;
        uint256 table = _alloc(slots);
        bool ok = true;
        assembly {
            calldatacopy(table, calldatasize(), shl(5, slots))
            let shift := add(16, sub(logD, bits))
            for {
                let p := keys
                let end := add(keys, shl(5, q))
            } lt(p, end) { p := add(p, 32) } {
                // Plus one, so that an empty slot is zero. Query numbers are below 2^16 - 1, so the row is unchanged.
                let key := add(mload(p), 1)
                let at := add(table, shl(5, shr(shift, key)))
                for {} 1 {} {
                    let held := mload(at)
                    if iszero(held) { break }
                    if gt(held, key) {
                        mstore(at, key)
                        key := held
                    }
                    at := add(at, 32)
                }
                mstore(at, key)
            }
            let last := not(0)
            let w := pairs
            for {
                let p := table
                let end := add(table, shl(5, slots))
            } lt(p, end) { p := add(p, 32) } {
                let key := mload(p)
                if key {
                    key := sub(key, 1)
                    let leaf := mload(add(leaves, shl(5, and(key, 0xffff))))
                    key := shr(16, key)
                    switch eq(key, last)
                    case 1 { ok := and(ok, eq(leaf, mload(sub(w, 32)))) }
                    default {
                        mstore(w, key)
                        mstore(add(w, 32), leaf)
                        w := add(w, 64)
                        last := key
                    }
                }
            }
            n := shr(6, sub(w, pairs))
        }
        if (!ok) revert MerkleRoot(i);
    }

    /// The root above n distinct, sorted (row number, leaf) pairs. Missing siblings come from hints, level by level
    /// from the leaves up and left to right. `pairs` needs room for one more pair, which ends the list.
    function _merkle(S memory s, uint256 pairs, uint256 n, uint256 depth)
        internal
        pure
        returns (uint256 root)
    {
        uint256 off = s.hp;
        assembly {
            let end := add(pairs, shl(6, n))
            for {} depth { depth := sub(depth, 1) } {
                mstore(end, not(0))
                let w := pairs
                for { let p := pairs } lt(p, end) {} {
                    let key := mload(p)
                    let side := shl(5, and(key, 1))
                    mstore(side, mload(add(p, 32)))
                    p := add(p, 64)
                    // In order, so a sibling that was opened too is the next pair, and the node is a left child.
                    switch eq(mload(p), xor(key, 1))
                    case 1 {
                        mstore(32, mload(add(p, 32)))
                        p := add(p, 64)
                    }
                    default {
                        mstore(xor(side, 32), calldataload(off))
                        off := add(off, 32)
                    }
                    mstore(w, shr(1, key))
                    mstore(add(w, 32), keccak256(0, 64))
                    w := add(w, 64)
                }
                end := w
            }
            root := mload(add(pairs, 32))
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
        // Each challenge next to 1 - r_j, so that a factor is one product and one sum.
        uint256 e = _alloc(2 * n);
        {
            uint256 r = s.r;
            assembly {
                for { let j := 0 } lt(j, n) { j := add(j, 1) } {
                    let rj := mload(add(r, shl(5, j)))
                    mstore(add(e, shl(6, j)), rj)
                    mstore(add(e, add(shl(6, j), 32)), addmod(1, sub(P, rj), P))
                }
            }
        }
        uint256 from = e;
        for (uint256 i; i < LAST; ++i) {
            from += 64 * ((_code(i) >> 16) & 0xff);
            (uint256 xs, uint256 count, uint256 gamma) = _group(s, i);
            total = addmod(total, _checks(xs, count, gamma, from, e + 64 * n), P);
        }
    }

    function _group(S memory s, uint256 i) internal pure returns (uint256 xs, uint256 count, uint256 gamma) {
        uint256 g = s.groups + 96 * i;
        assembly {
            xs := mload(g)
            count := mload(add(g, 32))
            gamma := mload(add(g, 64))
        }
    }

    /// Σ gamma^(k+1) Π_j (e[2j+1] + e[2j] x_k^(...)) over one round's checks, two points at a time.
    function _checks(uint256 xs, uint256 count, uint256 gamma, uint256 from, uint256 top)
        internal
        pure
        returns (uint256 acc)
    {
        assembly {
            let p := add(xs, shl(5, count))
            for {} gt(sub(p, xs), 32) {} {
                p := sub(p, 64)
                let x1 := mload(add(p, 32))
                let x0 := mload(p)
                let t1 := 1
                let t0 := 1
                for { let j := top } gt(j, from) {} {
                    j := sub(j, 64)
                    let rj := mload(j)
                    let cj := mload(add(j, 32))
                    t1 := mulmod(t1, addmod(cj, mulmod(rj, x1, P), P), P)
                    x1 := mulmod(x1, x1, P)
                    t0 := mulmod(t0, addmod(cj, mulmod(rj, x0, P), P), P)
                    x0 := mulmod(x0, x0, P)
                }
                acc := mulmod(addmod(mulmod(addmod(acc, t1, P), gamma, P), t0, P), gamma, P)
            }
            if gt(p, xs) {
                let x := mload(xs)
                let t := 1
                for { let j := top } gt(j, from) {} {
                    j := sub(j, 64)
                    t := mulmod(t, addmod(mload(add(j, 32)), mulmod(mload(j), x, P), P), P)
                    x := mulmod(x, x, P)
                }
                acc := mulmod(addmod(acc, t, P), gamma, P)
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
