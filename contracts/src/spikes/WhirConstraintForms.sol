// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {WhirField} from "./WhirField.sol";

/// @title WhirForms
/// @notice SPIKE ONLY, never wire into a pool. After the constraint argument of docs/spikes/CONSTRAINTS.md, every
/// claim about the witness is one claim <phi, W> = sigma, where phi depends on the circuit and the challenges.
/// WHIR leaves the verifier to evaluate phi at a random point. This contract does that from a table of the
/// circuit, so no commitment to the circuit has to be opened. It has not been audited or optimised.
///
/// Cell (s, p) is row s of block p; a block holds one Poseidon2 permutation. The table, stored as contract code:
/// 88 round constants, the coefficients, then the sparse forms (A, B, C of every product row, then the linear
/// rows with their digit runs). rust/whir-spike/constraints/model.py writes it.
///
/// Constants multiply one cell that the first linear row fixes to 1. That keeps sigma, which the transcript needs
/// before WHIR starts, independent of the table. The next rows are the public inputs.
abstract contract WhirForms is WhirField {
    address internal immutable TABLE;
    // Poseidon2's internal matrix: all ones plus this diagonal.
    uint256 internal immutable D0;
    uint256 internal immutable D1;
    uint256 internal immutable D2;
    uint256 internal immutable D3;
    /// 16 bits each: coefficients, product rows, log2 of them, linear rows, digit rows, log2 of them, first
    /// S-box row, first input row, mask cells, first mask cell, the cell fixed to 1, public inputs.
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

    /// eq(a[0..7], b[0..7])
    function _pair(uint256 a, uint256 b) internal pure returns (uint256 acc) {
        acc = 1;
        assembly {
            for { let i := 0 } lt(i, 224) { i := add(i, 32) } {
                let x := mload(add(a, i))
                let y := mload(add(b, i))
                let xy := mulmod(x, y, P)
                acc := mulmod(
                    acc,
                    addmod(addmod(1, sub(P, x), P), addmod(addmod(xy, xy, P), sub(P, y), P), P),
                    P
                )
            }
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
        uint256 k; // what multiplies the cell fixed to 1
        uint256 g; // power of gamma
        uint256 end; // just past the sumcheck point
        uint256 rp; // the block's part of rho
    }

    /// phi's multilinear extension at rho.
    /// @param point the constraint sumcheck's challenges, n words in memory
    /// @param gam combines the claims; beta combines the linear rows; eta weighs the sumcheck's mask
    /// @param rho the point WHIR ends at, `vars` words in memory
    function _phi(uint256 point, uint256 n, uint256 gam, uint256 beta, uint256 eta, uint256 rho, uint256 vars)
        internal
        view
        returns (uint256)
    {
        M memory m;
        m.end = point + 32 * n;
        _split(m, rho, vars);
        _table(m);
        m.ek = _weights(m.end - 7 * 32, 7);
        _poseidon(m, _pair(m.end - 14 * 32, m.rp), gam);
        uint256 g = mulmod(gam, gam, P);
        _digits(m, g);
        m.g = mulmod(g, gam, P);
        _sparse(m, _weights(m.end - 32 * _f(2), _f(2)), gam, beta);
        _masks(m, point, mulmod(m.g, eta, P));
        return addmod(m.phi, mulmod(m.k, _cell(m, _f(10)), P), P);
    }

    /// eq(rho, c) for cell c = 128 s + p.
    function _cell(M memory m, uint256 c) internal pure returns (uint256) {
        (uint256 es, uint256 ep) = (m.es, m.ep);
        assembly {
            es := mulmod(mload(add(es, shl(5, shr(7, c)))), mload(add(ep, shl(5, and(c, 127)))), P)
        }
        return es;
    }

    /// rho's bits: 3 of the block, the row, 4 of the block (the Merkle columns split on the first 3).
    function _split(M memory m, uint256 rho, uint256 vars) internal pure {
        uint256 rp;
        assembly {
            rp := mload(0x40)
            mstore(0x40, add(rp, 224))
            mcopy(rp, rho, 96)
            mcopy(add(rp, 96), add(rho, shl(5, sub(vars, 4))), 128)
        }
        m.rp = rp;
        m.ep = _weights(rp, 7);
        m.es = _weights(rho + 96, vars - 7);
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
    function _digits(M memory m, uint256 w) internal view {
        uint256 logJ = _f(5);
        uint256 from = m.end - 32 * logJ;
        uint256 acc = _inner(_weights(from, logJ), m.es, _f(4));
        m.phi = addmod(m.phi, mulmod(mulmod(w, _pair(from - 7 * 32, m.rp), P), acc, P), P);
    }

    /// A value's base-4 digits, 2^k of them in an aligned run: the weights 4^j factor over the index bits.
    function _run(uint256 x, uint256 rp, uint256 es, uint256 start, uint256 k)
        internal
        pure
        returns (uint256)
    {
        uint256 p = start & 127;
        assembly { x := mulmod(x, mload(add(es, shl(5, shr(7, start)))), P) }
        uint256 f = 4;
        for (uint256 b; b < 7; ++b) {
            uint256 r;
            assembly { r := mload(add(rp, shl(5, sub(6, b)))) }
            uint256 y =
                b < k ? addmod(1, mulmod(r, f - 1, P), P) : (p >> b) & 1 == 1 ? r : addmod(1, P - r, P);
            x = mulmod(x, y, P);
            unchecked {
                f = f * f;
            }
        }
        return x;
    }

    function _sparse(M memory m, uint256 em, uint256 gam, uint256 beta) internal view {
        uint256 ptr = _products(m, em, gam);
        m.g = mulmod(m.g, m.g, P); // gamma^6
        uint256 w = mulmod(m.g, gam, P);
        for (uint256 i = _f(3); i != 0; --i) {
            ptr = _runs(m, _form(m, ptr, w), w);
            w = mulmod(w, beta, P);
        }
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

    function _runs(M memory m, uint256 ptr, uint256 w) internal pure returns (uint256) {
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
            m.phi = addmod(m.phi, _run(c, m.rp, m.es, v >> 24, (v >> 16) & 0xff), P);
        }
        return ptr;
    }

    /// The sumcheck's mask polynomial: g0, then five coefficients per variable.
    function _masks(M memory m, uint256 point, uint256 w) internal view {
        uint256 cell = _f(9);
        uint256 acc = _cell(m, cell);
        for (; point != m.end; point += 32) {
            uint256 x;
            assembly { x := mload(point) }
            uint256 y = 1;
            for (uint256 e; e < 5; ++e) {
                y = mulmod(y, x, P);
                acc = addmod(acc, mulmod(y, _cell(m, ++cell), P), P);
            }
        }
        m.phi = addmod(m.phi, mulmod(acc, w, P), P);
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

/// @title WhirConstraintForms
/// @notice SPIKE ONLY. Evaluates a circuit's phi alone, to check it against the model and to measure it.
contract WhirConstraintForms is WhirForms {
    constructor(bytes memory blob, uint256[4] memory diag, uint256 shape) WhirForms(blob, diag, shape) {}

    function at(uint256[] calldata point, uint256 gam, uint256 beta, uint256 eta, uint256[] calldata rho)
        external
        view
        returns (uint256)
    {
        return _phi(_copy(point), point.length, gam, beta, eta, _copy(rho), rho.length);
    }

    function _copy(uint256[] calldata x) internal pure returns (uint256 ptr) {
        assembly {
            ptr := mload(0x40)
            mstore(0x40, add(ptr, shl(5, x.length)))
            calldatacopy(ptr, x.offset, shl(5, x.length))
        }
    }
}
