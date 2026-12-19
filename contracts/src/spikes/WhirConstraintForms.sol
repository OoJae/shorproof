// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

/// @title WhirConstraintForms
/// @notice SPIKE ONLY, never wire into a pool. After the constraint argument of docs/spikes/CONSTRAINTS.md, every
/// claim about the witness is one claim <phi, W> = sigma, where phi depends on the circuit and the challenges.
/// WHIR leaves the verifier to evaluate phi at a random point. This contract does that from a table of the
/// circuit, so no commitment to the circuit has to be opened. It measures what that costs, and has not been
/// audited or optimised.
///
/// Cell (s, p) is row s of block p; a block holds one Poseidon2 permutation. The table, stored as contract code:
/// 88 round constants, the coefficients, then the sparse forms (A, B, C of every product row, then the linear
/// rows with their digit runs). rust/whir-spike/constraints/model.py writes it.
contract WhirConstraintForms {
    uint256 internal constant P =
        21888242871839275222246405745257275088548364400416034343698204186575808495617;
    address internal immutable TABLE;
    // Poseidon2's internal matrix: all ones plus this diagonal.
    uint256 internal immutable D0;
    uint256 internal immutable D1;
    uint256 internal immutable D2;
    uint256 internal immutable D3;
    /// 16 bits each: coefficients, product rows, log2 of them, linear rows, digit rows, log2 of them, first
    /// S-box row, first input row, mask cells, first mask cell.
    uint256 internal immutable SHAPE;

    constructor(bytes memory blob, uint256[4] memory diag, uint256 shape) {
        // Runtime code: one STOP byte, then the table.
        bytes memory init = abi.encodePacked(hex"61", uint16(blob.length + 1), hex"80600a3d393df300", blob);
        address a;
        assembly { a := create(0, add(init, 32), mload(init)) }
        require(a != address(0), "table");
        TABLE = a;
        (D0, D1, D2, D3) = (diag[0], diag[1], diag[2], diag[3]);
        SHAPE = shape;
    }

    /// Field i of SHAPE.
    function _f(uint256 i) internal view returns (uint256) {
        return (SHAPE >> (16 * i)) & 0xffff;
    }

    /// eq(r[from..from+k], b) for every b in {0,1}^k, first coordinate most significant.
    function _eq(uint256[] memory r, uint256 from, uint256 k) internal pure returns (uint256 w) {
        assembly {
            w := mload(0x40)
            mstore(0x40, add(w, shl(add(k, 5), 1)))
            mstore(w, 1)
            let len := 32
            r := add(add(r, 32), shl(5, from))
            for { let j := 0 } lt(j, k) { j := add(j, 1) } {
                let x := mload(add(r, shl(5, j)))
                for { let e := len } e {} {
                    e := sub(e, 32)
                    let v := mload(add(w, e))
                    let hi := mulmod(v, x, P)
                    mstore(add(w, add(shl(1, e), 32)), hi)
                    mstore(add(w, shl(1, e)), addmod(v, sub(P, hi), P))
                }
                len := shl(1, len)
            }
        }
    }

    /// eq(a[from..from+7], b).
    function _pair(uint256[] memory a, uint256 from, uint256[] memory b) internal pure returns (uint256 acc) {
        acc = 1;
        for (uint256 i; i < 7; ++i) {
            uint256 x = a[from + i];
            uint256 y = b[i];
            uint256 xy = mulmod(x, y, P);
            acc = mulmod(acc, addmod(addmod(1, P - x, P), addmod(addmod(xy, xy, P), P - y, P), P), P);
        }
    }

    struct M {
        uint256 rc; // round constants
        uint256 coefs; // coefficients
        uint256 stream; // sparse forms
        uint256 ep; // eq table over blocks, at rho
        uint256 es; // eq table over rows, at rho
        uint256 ek; // eq table over S-boxes, at the sumcheck point
        uint256 phi; // the result
        uint256 k; // weighted sum of the constraints' constants
        uint256 g; // power of gamma
    }

    /// @param point the constraint sumcheck's challenges
    /// @param gam combines the claims; beta combines the linear rows
    /// @param rho the point WHIR ends at
    /// @return phi's multilinear extension at rho, and what the constants add to the right-hand side
    function at(uint256[] calldata point, uint256 gam, uint256 beta, uint256[] calldata rho)
        external
        view
        returns (uint256, uint256)
    {
        M memory m;
        uint256[] memory pt = point;
        uint256[] memory rp = _split(m, rho);
        _table(m);
        m.ek = _eq(pt, pt.length - 7, 7);
        _poseidon(m, _pair(pt, pt.length - 14, rp), gam);
        _digits(m, pt, rp, mulmod(gam, gam, P));
        m.g = mulmod(mulmod(gam, gam, P), gam, P);
        _sparse(m, _eq(pt, pt.length - _f(2), _f(2)), gam, beta, rp);
        return (m.phi, (2 * P - m.k) % P);
    }

    /// rho's bits: 3 of the block, the row, 4 of the block (the Merkle columns split on the first 3).
    function _split(M memory m, uint256[] calldata rho) internal pure returns (uint256[] memory rp) {
        rp = new uint256[](7);
        uint256[] memory rs = new uint256[](rho.length - 7);
        for (uint256 i; i < 3; ++i) {
            rp[i] = rho[i];
        }
        for (uint256 i; i < rs.length; ++i) {
            rs[i] = rho[3 + i];
        }
        for (uint256 i; i < 4; ++i) {
            rp[3 + i] = rho[3 + rs.length + i];
        }
        m.ep = _eq(rp, 0, 7);
        m.es = _eq(rs, 0, rs.length);
    }

    function _table(M memory m) internal view {
        address t = TABLE;
        uint256 p;
        assembly {
            let size := sub(extcodesize(t), 1)
            p := mload(0x40)
            extcodecopy(t, p, 1, size)
            mstore(0x40, and(add(add(p, size), 63), not(31)))
        }
        m.rc = p;
        m.coefs = p + 88 * 32;
        m.stream = m.coefs + 32 * _f(0);
    }

    function _inner(uint256 x, uint256 y, uint256 n) internal pure returns (uint256 acc) {
        assembly {
            for { let e := shl(5, n) } e {} {
                e := sub(e, 32)
                acc := addmod(acc, mulmod(mload(add(x, e)), mload(add(y, e)), P), P)
            }
        }
    }

    function _poseidon(M memory m, uint256 pair, uint256 gam) internal view {
        uint256 box = m.es + 32 * _f(6);
        m.k = _inner(m.ek, m.rc, 88);
        uint256 outs = _inner(m.ek, box, 88);
        m.phi = mulmod(pair, addmod(_walk(m.ek, box, m.es + 32 * _f(7)), mulmod(gam, outs, P), P), P);
    }

    /// The sum over S-boxes of ek times the S-box's input. Inputs are linear in the cells, so one pass over the
    /// rounds with es in place of the cells gives it.
    function _walk(uint256 ek, uint256 box, uint256 inp) internal view returns (uint256 acc) {
        uint256[4] memory d = [D0, D1, D2, D3];
        assembly {
            function ext(a, b, c, e) -> w, x, y, z {
                let t0 := add(a, b)
                let t1 := add(c, e)
                y := addmod(add(b, b), t1, P)
                w := addmod(add(e, e), t0, P)
                z := addmod(mulmod(t1, 4, P), w, P)
                x := addmod(mulmod(t0, 4, P), y, P)
                w := addmod(w, x, P)
                y := addmod(y, z, P)
            }
            let a, b, c, e := ext(mload(inp), mload(add(inp, 32)), mload(add(inp, 64)), mload(add(inp, 96)))
            for { let r := 0 } lt(r, 64) { r := add(r, 1) } {
                acc := addmod(acc, mulmod(mload(ek), a, P), P)
                a := mload(box)
                switch or(lt(r, 4), gt(r, 59))
                case 1 {
                    acc := addmod(acc, mulmod(mload(add(ek, 32)), b, P), P)
                    acc := addmod(acc, mulmod(mload(add(ek, 64)), c, P), P)
                    acc := addmod(acc, mulmod(mload(add(ek, 96)), e, P), P)
                    a, b, c, e := ext(a, mload(add(box, 32)), mload(add(box, 64)), mload(add(box, 96)))
                    ek := add(ek, 128)
                    box := add(box, 128)
                }
                default {
                    let t := addmod(add(a, b), add(c, e), P)
                    a := addmod(t, mulmod(a, mload(d), P), P)
                    b := addmod(t, mulmod(b, mload(add(d, 32)), P), P)
                    c := addmod(t, mulmod(c, mload(add(d, 64)), P), P)
                    e := addmod(t, mulmod(e, mload(add(d, 96)), P), P)
                    ek := add(ek, 32)
                    box := add(box, 32)
                }
            }
        }
    }

    /// The digit rows, where every cell is 0, 1, 2 or 3.
    function _digits(M memory m, uint256[] memory pt, uint256[] memory rp, uint256 w) internal view {
        uint256 logJ = _f(5);
        uint256 rows = _f(4);
        uint256 n = pt.length;
        uint256 t = _eq(pt, n - logJ, logJ);
        uint256 es = m.es;
        uint256 acc;
        assembly {
            for { let e := shl(5, rows) } e {} {
                e := sub(e, 32)
                acc := addmod(acc, mulmod(mload(add(t, e)), mload(add(es, e)), P), P)
            }
        }
        m.phi = addmod(m.phi, mulmod(mulmod(w, _pair(pt, n - logJ - 7, rp), P), acc, P), P);
    }

    /// A value's base-4 digits, 2^k of them in an aligned run: the weights 4^j factor over the index bits.
    function _run(uint256 x, uint256[] memory rp, uint256 es, uint256 start, uint256 k)
        internal
        pure
        returns (uint256)
    {
        uint256 p = start & 127;
        assembly { x := mulmod(x, mload(add(es, shl(5, shr(7, start)))), P) }
        uint256 f = 4;
        for (uint256 b; b < 7; ++b) {
            uint256 r = rp[6 - b];
            uint256 y =
                b < k ? addmod(1, mulmod(r, f - 1, P), P) : (p >> b) & 1 == 1 ? r : addmod(1, P - r, P);
            x = mulmod(x, y, P);
            unchecked {
                f = f * f;
            }
        }
        return x;
    }

    function _sparse(M memory m, uint256 em, uint256 gam, uint256 beta, uint256[] memory rp) internal view {
        uint256 ptr = _products(m, em, gam);
        m.g = mulmod(m.g, m.g, P); // gamma^6
        uint256 w = mulmod(m.g, gam, P);
        for (uint256 i = _f(3); i != 0; --i) {
            ptr = _runs(m, _form(m, ptr, w), w, rp);
            w = mulmod(w, beta, P);
        }
        _masks(m);
    }

    function _products(M memory m, uint256 em, uint256 gam) internal view returns (uint256 ptr) {
        ptr = m.stream;
        uint256 g = m.g;
        for (uint256 end = em + 32 * _f(1); em != end; em += 32) {
            uint256 w;
            assembly { w := mulmod(mload(em), g, P) }
            ptr = _form(m, ptr, w);
            w = mulmod(w, gam, P);
            ptr = _form(m, ptr, w);
            w = mulmod(w, gam, P);
            ptr = _form(m, ptr, w);
        }
    }

    function _runs(M memory m, uint256 ptr, uint256 w, uint256[] memory rp) internal pure returns (uint256) {
        uint256 runs;
        assembly {
            runs := byte(0, mload(ptr))
            ptr := add(ptr, 1)
        }
        for (; runs != 0; --runs) {
            uint256 v;
            uint256 c = m.coefs;
            assembly {
                v := shr(216, mload(ptr))
                ptr := add(ptr, 5)
                c := mulmod(w, mload(add(c, shl(5, and(v, 0xffff)))), P)
            }
            m.phi = addmod(m.phi, _run(c, rp, m.es, v >> 24, (v >> 16) & 0xff), P);
        }
        return ptr;
    }

    /// The sumcheck's mask polynomial: g0, then five coefficients per variable.
    function _masks(M memory m) internal view {
        uint256 cell = _f(9);
        uint256 es = m.es;
        uint256 ep = m.ep;
        uint256 acc;
        uint256 n = (_f(8) - 1) / 5;
        uint256 g = m.g;
        assembly {
            function at_(c, s, p) -> v {
                v := mulmod(mload(add(s, shl(5, shr(7, c)))), mload(add(p, shl(5, and(c, 127)))), P)
            }
            acc := at_(cell, es, ep)
            for { let j := 0 } lt(j, n) { j := add(j, 1) } {
                let x := calldataload(add(add(4, calldataload(4)), shl(5, add(j, 1))))
                let y := 1
                for { let e := 0 } lt(e, 5) { e := add(e, 1) } {
                    cell := add(cell, 1)
                    y := mulmod(y, x, P)
                    acc := addmod(acc, mulmod(y, at_(cell, es, ep), P), P)
                }
            }
            acc := mulmod(acc, g, P)
        }
        m.phi = addmod(m.phi, acc, P);
    }

    /// Read one sparse form, add its value times w, and return where the next one starts.
    function _form(M memory m, uint256 ptr, uint256 w) internal pure returns (uint256) {
        uint256 es = m.es;
        uint256 ep = m.ep;
        uint256 coefs = m.coefs;
        uint256 acc;
        uint256 k;
        assembly {
            let h := byte(0, mload(ptr))
            ptr := add(ptr, 1)
            if and(h, 0x80) {
                k := mulmod(w, mload(add(coefs, shl(5, shr(240, mload(ptr))))), P)
                ptr := add(ptr, 2)
                h := and(h, 0x7f)
            }
            for { let end := add(ptr, mul(3, h)) } lt(ptr, end) { ptr := add(ptr, 3) } {
                let t := shr(232, mload(ptr))
                let v := mulmod(mload(add(es, shl(5, shr(16, t)))), mload(add(ep, and(shr(4, t), 0xfe0))), P)
                let c := and(t, 0x1ff)
                if c { v := mulmod(v, mload(add(coefs, shl(5, c))), P) }
                acc := add(acc, v)
                if shr(255, acc) { acc := mod(acc, P) }
            }
            acc := mulmod(acc, w, P)
        }
        m.phi = addmod(m.phi, acc, P);
        if (k != 0) m.k = addmod(m.k, k, P);
        return ptr;
    }
}
