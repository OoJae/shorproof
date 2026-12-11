// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;


/// @title FriSpikeVerifier
/// @notice SPIKE ONLY, never wire into a pool. It verifies the DEEP-FRI batch openings that
/// rust/fri-spike produces, to measure what a hash-based proof costs on Robinhood Chain
/// (docs/spikes/HASH_VERIFIER.md).
///
/// - Field: BN254's scalar field, the one our Noir circuits use, so Poseidon2 stays native.
/// - Hash: keccak256, for the Merkle trees and the Fiat-Shamir transcript.
/// - Columns: `w` committed columns of degree < N sit on a domain of size D = N / rate, one Merkle
///   leaf per row. They are opened at z and z·ω_N.
/// - FRI: the DEEP quotient goes through FRI with arity `a`, grinding, and a final polynomial sent
///   in the clear.
///
/// This is the part of a hash-based SNARK that dominates proof size and gas. There is no
/// constraint system behind the columns. The parameters come from the proof header, and the
/// contract refuses anything below 100 bits of proven (Johnson-bound) query soundness. A real
/// verifier would hardcode them.
contract FriSpikeVerifier {
    uint256 internal constant P = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    /// A primitive 2^28-th root of unity (arkworks' TWO_ADIC_ROOT_OF_UNITY for BN254 Fr).
    uint256 internal constant ROOT28 = 19103219067921713944291392827692070036145651957329286315305642004821462161904;
    uint256 internal constant INV2 = 10944121435919637611123202872628637544274182200208017171849102093287904247809;
    /// Per-query soundness is sqrt(rate)·(1 + 1/32): logRho/2 - 0.0444 bits. Required total: 100 bits.
    uint256 internal constant MIN_MILLIBITS = 100_000;

    error Malformed();
    error NotInField();
    error ZInDomain();
    error Grinding();
    error TooWeak();
    error TraceRoot();
    error LayerRoot(uint256 layer);
    error Deep();
    error Fold(uint256 layer);
    error Final();

    struct S {
        uint256 logN;
        uint256 logRho;
        uint256 w;
        uint256 logA;
        uint256 L;
        uint256 q;
        uint256 grind;
        uint256 finalLen;
        uint256 logD;
        uint256 a;
        uint256 ptr;
        uint256 end;
        bytes32 st;
        uint256 z;
        uint256 zw;
        uint256 alpha;
        uint256 alphaW;
        uint256 oodOff;
        uint256 rootsOff;
        uint256 finalOff;
        uint256 omegaD;
        uint256[] betas;
        uint256[] mu; // μ^k, k < a
        uint256[] muInv; // μ^-k, k < a
    }

    /// Per-query state between layers: position, expected value, and the point x and 1/x.
    /// At layer 0 `val` is unused and (`da`, `db`) hold the DEEP numerators.
    struct Q {
        uint256 n;
        uint256[] pos;
        uint256[] val;
        uint256[] x;
        uint256[] xinv;
        uint256[] da;
        uint256[] db;
    }

    function verify(bytes calldata proof) external pure returns (bool) {
        S memory s;
        s.ptr = _offset(proof);
        s.end = s.ptr + proof.length;
        _header(s);
        Q memory qs = _queries(s);
        _trace(s, qs);
        for (uint256 li = 0; li < s.L; ++li) {
            _layer(s, qs, li);
        }
        _final(s, qs);
        if (s.ptr != s.end) revert Malformed();
        return true;
    }

    // ---------------------------------------------------------------- header and transcript

    function _header(S memory s) internal pure {
        uint256 w0 = _word(s);
        if (w0 >> 88 != 0) revert Malformed();
        s.logN = w0 & 0xff;
        s.logRho = (w0 >> 8) & 0xff;
        s.w = (w0 >> 16) & 0xffff;
        s.logA = (w0 >> 32) & 0xff;
        s.L = (w0 >> 40) & 0xff;
        s.q = (w0 >> 48) & 0xffff;
        s.grind = (w0 >> 64) & 0xff;
        s.finalLen = (w0 >> 72) & 0xffff;
        s.logD = s.logN + s.logRho;
        if (
            s.logD > 28 || s.logRho == 0 || s.w == 0 || s.logA == 0 || s.q == 0 || s.grind > 64
                || s.L != s.logN / s.logA || s.L == 0 || s.finalLen != (1 << s.logN) >> (s.logA * s.L)
        ) revert Malformed();
        if (s.q * (s.logRho * 500 - 44) + s.grind * 1000 < MIN_MILLIBITS) revert TooWeak();
        s.a = 1 << s.logA;
        s.st = keccak256(abi.encodePacked(w0));

        // Trace root -> z (outside the domain) -> out-of-domain values -> alpha.
        _absorb(s, _word(s));
        s.z = _squeeze(s);
        uint256 omega = ROOT28;
        for (uint256 i = s.logD; i < 28; ++i) {
            omega = mulmod(omega, omega, P);
        }
        s.omegaD = omega;
        if (_pow(s.z, 1 << s.logD) == 1) revert ZInDomain();
        uint256 omegaN = omega;
        for (uint256 i = 0; i < s.logRho; ++i) {
            omegaN = mulmod(omegaN, omegaN, P);
        }
        s.zw = mulmod(s.z, omegaN, P);
        s.oodOff = s.ptr;
        _checkFieldRange(s.ptr, 2 * s.w);
        _absorbCalldata(s, s.ptr, 64 * s.w);
        s.ptr += 64 * s.w;
        s.alpha = _squeeze(s);
        s.alphaW = _pow(s.alpha, s.w);

        // One root per FRI layer, each followed by its folding challenge.
        s.rootsOff = s.ptr;
        s.betas = new uint256[](s.L);
        for (uint256 li = 0; li < s.L; ++li) {
            _absorb(s, _word(s));
            s.betas[li] = _squeeze(s);
        }
        s.finalOff = s.ptr;
        _checkFieldRange(s.ptr, s.finalLen);
        _absorbCalldata(s, s.ptr, 32 * s.finalLen);
        s.ptr += 32 * s.finalLen;

        // Proof of work, then absorb the nonce.
        uint256 nonce = _word(s);
        if (s.grind > 0 && uint256(keccak256(abi.encodePacked(s.st, nonce))) >> (256 - s.grind) != 0) {
            revert Grinding();
        }
        _absorb(s, nonce);

        // μ = primitive a-th root of unity, with μ^k and μ^-k tables.
        uint256 mu = _pow(s.omegaD, (1 << s.logD) >> s.logA);
        s.mu = new uint256[](s.a);
        s.muInv = new uint256[](s.a);
        s.mu[0] = 1;
        s.muInv[0] = 1;
        for (uint256 k = 1; k < s.a; ++k) {
            s.mu[k] = mulmod(s.mu[k - 1], mu, P);
        }
        for (uint256 k = 1; k < s.a; ++k) {
            s.muInv[k] = s.mu[s.a - k];
        }
    }

    function _queries(S memory s) internal pure returns (Q memory qs) {
        uint256 mask = (1 << s.logD) - 1;
        uint256 q = s.q;
        uint256[] memory idx = new uint256[](q);
        bytes32 st = s.st;
        uint256 n;
        // Draw idx_t = keccak(st ‖ t) mod D, insertion-sorted with duplicates dropped.
        assembly {
            let base := add(idx, 32)
            let scratch := mload(0x40)
            mstore(scratch, st)
            for { let t := 0 } lt(t, q) { t := add(t, 1) } {
                mstore(add(scratch, 32), t)
                let v := and(keccak256(scratch, 64), mask)
                let j := n
                let dup := 0
                for {} gt(j, 0) {} {
                    let prev := mload(add(base, shl(5, sub(j, 1))))
                    if iszero(gt(prev, v)) {
                        dup := eq(prev, v)
                        break
                    }
                    j := sub(j, 1)
                }
                if iszero(dup) {
                    for { let k := n } gt(k, j) { k := sub(k, 1) } {
                        mstore(add(base, shl(5, k)), mload(add(base, shl(5, sub(k, 1)))))
                    }
                    mstore(add(base, shl(5, j)), v)
                    n := add(n, 1)
                }
            }
        }
        qs.n = n;
        qs.pos = idx;
    }

    // ---------------------------------------------------------------- trace rows (DEEP numerators)

    function _trace(S memory s, Q memory qs) internal pure {
        uint256 n = qs.n;
        bytes32[] memory leaves = new bytes32[](n);
        qs.x = new uint256[](n);
        qs.xinv = new uint256[](n);
        qs.da = new uint256[](n);
        qs.db = new uint256[](n);
        uint256 omegaDInv = _pow(s.omegaD, (1 << s.logD) - 1);
        for (uint256 k = 0; k < n; ++k) {
            (leaves[k], qs.da[k], qs.db[k]) = _row(s, s.ptr);
            s.ptr += 32 * s.w;
            qs.x[k] = _pow(s.omegaD, qs.pos[k]);
            qs.xinv[k] = _pow(omegaDInv, qs.pos[k]);
        }
        uint256 traceRoot;
        uint256 off = s.oodOff - 32;
        assembly {
            traceRoot := calldataload(off)
        }
        if (uint256(_merkle(s, qs.pos, leaves, n, s.logD)) != traceRoot) revert TraceRoot();
    }

    /// Leaf hash of one row and the two Horner sums Σ α^c (r_c - f_c(z)), Σ α^c (r_c - f_c(zω)).
    function _row(S memory s, uint256 off) internal pure returns (bytes32 h, uint256 da, uint256 db) {
        uint256 w = s.w;
        uint256 alpha = s.alpha;
        uint256 ood = s.oodOff;
        bool bad;
        assembly {
            let m := mload(0x40)
            calldatacopy(m, off, mul(w, 32))
            h := keccak256(m, mul(w, 32))
            for { let c := w } gt(c, 0) {} {
                c := sub(c, 1)
                let v := calldataload(add(off, mul(c, 32)))
                bad := or(bad, iszero(lt(v, P)))
                let fz := calldataload(add(ood, mul(c, 32)))
                let fzw := calldataload(add(ood, mul(add(c, w), 32)))
                da := addmod(mulmod(da, alpha, P), addmod(v, sub(P, fz), P), P)
                db := addmod(mulmod(db, alpha, P), addmod(v, sub(P, fzw), P), P)
            }
        }
        if (bad) revert NotInField();
    }

    // ---------------------------------------------------------------- FRI layers

    /// Working state for one FRI layer (kept in memory to stay within the EVM stack).
    struct Lyr {
        uint256 li;
        uint256 logHalf;
        uint256 mask;
        uint256 m;
        uint256[] order;
        bytes32[] leaves;
    }

    function _layer(S memory s, Q memory qs, uint256 li) internal pure {
        Lyr memory y;
        y.li = li;
        y.logHalf = s.logD - s.logA * (li + 1);
        y.mask = (1 << y.logHalf) - 1;
        y.order = _orderByLeaf(qs, y.mask);
        y.leaves = new bytes32[](qs.n);
        Q memory next;
        next.pos = new uint256[](qs.n);
        next.val = new uint256[](qs.n);
        next.x = new uint256[](qs.n);
        next.xinv = new uint256[](qs.n);
        uint256 i = 0;
        while (i < qs.n) {
            i = _leaf(s, qs, next, y, i);
        }
        uint256 root;
        uint256 rootOff = s.rootsOff + 32 * li;
        assembly {
            root := calldataload(rootOff)
        }
        if (uint256(_merkle(s, next.pos, y.leaves, y.m, y.logHalf)) != root) revert LayerRoot(li);
        qs.n = y.m;
        qs.pos = next.pos;
        qs.val = next.val;
        qs.x = next.x;
        qs.xinv = next.xinv;
    }

    /// Queries sorted by leaf (pos mod half). Positions are unique, so a leaf can repeat.
    function _orderByLeaf(Q memory qs, uint256 mask) internal pure returns (uint256[] memory order) {
        uint256 n = qs.n;
        order = new uint256[](n);
        uint256[] memory pos = qs.pos;
        assembly {
            let ob := add(order, 32)
            let pb := add(pos, 32)
            for { let i := 0 } lt(i, n) { i := add(i, 1) } {
                let key := and(mload(add(pb, shl(5, i))), mask)
                let j := i
                for {} gt(j, 0) {} {
                    let prev := mload(add(ob, shl(5, sub(j, 1))))
                    if iszero(gt(and(mload(add(pb, shl(5, prev))), mask), key)) { break }
                    mstore(add(ob, shl(5, j)), prev)
                    j := sub(j, 1)
                }
                mstore(add(ob, shl(5, j)), i)
            }
        }
    }

    /// Read the coset leaf that holds order[i], check every query landing in it (the DEEP
    /// quotient at layer 0, the previous fold after that), fold it, and record it as the next
    /// layer's query. Returns the next unchecked position in `order`.
    function _leaf(S memory s, Q memory qs, Q memory next, Lyr memory y, uint256 i) internal pure returns (uint256) {
        uint256 off = s.ptr;
        s.ptr += 32 * s.a;
        uint256 leaf = qs.pos[y.order[i]] & y.mask;
        // Coset base x0 = x·μ^-k (and 1/x0), from the first query in this leaf.
        uint256 x0;
        uint256 x0inv;
        {
            uint256 q0 = y.order[i];
            uint256 k0 = qs.pos[q0] >> y.logHalf;
            x0 = mulmod(qs.x[q0], s.muInv[k0], P);
            x0inv = mulmod(qs.xinv[q0], s.mu[k0], P);
        }
        while (i < qs.n && (qs.pos[y.order[i]] & y.mask) == leaf) {
            _checkQuery(s, qs, y, y.order[i], off);
            ++i;
        }
        uint256 m = y.m;
        (y.leaves[m], next.val[m]) = _fold(s, off, x0inv, s.betas[y.li]);
        for (uint256 r = 0; r < s.logA; ++r) {
            x0 = mulmod(x0, x0, P);
            x0inv = mulmod(x0inv, x0inv, P);
        }
        next.pos[m] = leaf;
        next.x[m] = x0;
        next.xinv[m] = x0inv;
        y.m = m + 1;
        return i;
    }

    /// Query qi's value in the coset at `off` must match the DEEP quotient (layer 0) or the
    /// previous fold (later layers).
    function _checkQuery(S memory s, Q memory qs, Lyr memory y, uint256 qi, uint256 off) internal pure {
        uint256 k = qs.pos[qi] >> y.logHalf;
        uint256 v;
        assembly {
            v := calldataload(add(off, mul(k, 32)))
        }
        if (y.li == 0) {
            _checkDeep(s, v, qs.x[qi], qs.da[qi], qs.db[qi]);
        } else if (v != qs.val[qi]) {
            revert Fold(y.li);
        }
    }

    /// Layer-0 value v must equal the DEEP quotient at x, checked without inversions:
    /// v·(x - z)(x - zω) == da·(x - zω) + α^w·db·(x - z).
    function _checkDeep(S memory s, uint256 v, uint256 x, uint256 da, uint256 db) internal pure {
        uint256 xz = addmod(x, P - s.z, P);
        uint256 xzw = addmod(x, P - s.zw, P);
        uint256 lhs = mulmod(mulmod(v, xz, P), xzw, P);
        uint256 rhs = addmod(mulmod(da, xzw, P), mulmod(mulmod(s.alphaW, db, P), xz, P), P);
        if (lhs != rhs) revert Deep();
    }

    /// Hash the coset leaf and fold its `a` values (points x0·μ^k) to the value at x0^a by
    /// log2(a) binary folds: f'(x²) = (f(x) + f(-x))/2 + β·(f(x) - f(-x))/(2x), β squared each time.
    function _fold(S memory s, uint256 off, uint256 x0inv, uint256 beta)
        internal
        pure
        returns (bytes32 h, uint256 out)
    {
        uint256 a = s.a;
        uint256[] memory v = new uint256[](a);
        bool bad;
        assembly {
            let dst := add(v, 32)
            calldatacopy(dst, off, mul(a, 32))
            h := keccak256(dst, mul(a, 32))
            for { let t := 0 } lt(t, a) { t := add(t, 1) } {
                bad := or(bad, iszero(lt(mload(add(dst, mul(t, 32))), P)))
            }
        }
        if (bad) revert NotInField();
        uint256[] memory muInv = s.muInv;
        assembly {
            let dst := add(v, 32)
            let tbl := add(muInv, 32)
            let m := a
            let bi := x0inv
            let b := beta
            let step := 1
            for {} gt(m, 1) {} {
                let half := shr(1, m)
                for { let k := 0 } lt(k, half) { k := add(k, 1) } {
                    let xinv := mulmod(bi, mload(add(tbl, mul(mul(k, step), 32))), P)
                    let pe := add(dst, mul(k, 32))
                    let e := mload(pe)
                    let o := mload(add(dst, mul(add(k, half), 32)))
                    let t := addmod(addmod(e, o, P), mulmod(mulmod(b, xinv, P), addmod(e, sub(P, o), P), P), P)
                    mstore(pe, mulmod(t, INV2, P))
                }
                bi := mulmod(bi, bi, P)
                b := mulmod(b, b, P)
                step := shl(1, step)
                m := half
            }
            out := mload(dst)
        }
    }

    // ---------------------------------------------------------------- final polynomial

    function _final(S memory s, Q memory qs) internal pure {
        uint256 off = s.finalOff;
        uint256 len = s.finalLen;
        for (uint256 k = 0; k < qs.n; ++k) {
            uint256 x = qs.x[k];
            uint256 acc;
            assembly {
                for { let t := len } gt(t, 0) {} {
                    t := sub(t, 1)
                    acc := addmod(mulmod(acc, x, P), calldataload(add(off, mul(t, 32))), P)
                }
            }
            if (acc != qs.val[k]) revert Final();
        }
    }

    // ---------------------------------------------------------------- helpers

    /// Rebuild a Merkle root from sorted unique leaf indices, taking missing siblings from the
    /// proof in order (level by level, left to right).
    function _merkle(S memory s, uint256[] memory idxIn, bytes32[] memory hIn, uint256 n, uint256 depth)
        internal
        pure
        returns (bytes32 root)
    {
        uint256[] memory idx = new uint256[](n);
        bytes32[] memory h = new bytes32[](n);
        uint256 ptr = s.ptr;
        bool ok;
        assembly {
            let ib := add(idx, 32)
            let hb := add(h, 32)
            let iin := add(idxIn, 32)
            let hin := add(hIn, 32)
            for { let i := 0 } lt(i, n) { i := add(i, 1) } {
                mstore(add(ib, shl(5, i)), mload(add(iin, shl(5, i))))
                mstore(add(hb, shl(5, i)), mload(add(hin, shl(5, i))))
            }
            for { let lvl := 0 } lt(lvl, depth) { lvl := add(lvl, 1) } {
                let m := 0
                let i := 0
                for {} lt(i, n) {} {
                    let x := mload(add(ib, shl(5, i)))
                    let hv := mload(add(hb, shl(5, i)))
                    switch and(x, 1)
                    case 0 {
                        let paired := 0
                        if lt(add(i, 1), n) { paired := eq(mload(add(ib, shl(5, add(i, 1)))), add(x, 1)) }
                        switch paired
                        case 1 {
                            mstore(0x00, hv)
                            mstore(0x20, mload(add(hb, shl(5, add(i, 1)))))
                            i := add(i, 2)
                        }
                        default {
                            mstore(0x00, hv)
                            mstore(0x20, calldataload(ptr))
                            ptr := add(ptr, 32)
                            i := add(i, 1)
                        }
                    }
                    default {
                        mstore(0x00, calldataload(ptr))
                        mstore(0x20, hv)
                        ptr := add(ptr, 32)
                        i := add(i, 1)
                    }
                    mstore(add(hb, shl(5, m)), keccak256(0x00, 0x40))
                    mstore(add(ib, shl(5, m)), shr(1, x))
                    m := add(m, 1)
                }
                n := m
            }
            ok := eq(n, 1)
            root := mload(hb)
        }
        if (!ok) revert Malformed();
        s.ptr = ptr;
    }

    function _offset(bytes calldata b) internal pure returns (uint256 o) {
        assembly {
            o := b.offset
        }
    }

    function _word(S memory s) internal pure returns (uint256 v) {
        uint256 p = s.ptr;
        assembly {
            v := calldataload(p)
        }
        s.ptr = p + 32;
    }

    function _checkFieldRange(uint256 off, uint256 count) internal pure {
        bool bad;
        assembly {
            for { let t := 0 } lt(t, count) { t := add(t, 1) } {
                bad := or(bad, iszero(lt(calldataload(add(off, mul(t, 32))), P)))
            }
        }
        if (bad) revert NotInField();
    }

    function _absorb(S memory s, uint256 x) internal pure {
        s.st = keccak256(abi.encodePacked(s.st, x));
    }

    function _absorbCalldata(S memory s, uint256 off, uint256 len) internal pure {
        bytes32 st = s.st;
        assembly {
            let m := mload(0x40)
            mstore(m, st)
            calldatacopy(add(m, 32), off, len)
            st := keccak256(m, add(len, 32))
        }
        s.st = st;
    }

    function _squeeze(S memory s) internal pure returns (uint256) {
        s.st = keccak256(abi.encodePacked(s.st));
        return uint256(s.st) % P;
    }

    function _pow(uint256 b, uint256 e) internal pure returns (uint256 r) {
        assembly {
            r := 1
            for {} gt(e, 0) { e := shr(1, e) } {
                if and(e, 1) { r := mulmod(r, b, P) }
                b := mulmod(b, b, P)
            }
        }
    }
}
