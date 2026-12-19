// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {WhirField} from "./WhirField.sol";

/// @title WhirForms
/// @notice SPIKE ONLY, never wire into a pool. After the constraint argument of docs/spikes/CONSTRAINTS.md, every
/// claim about the witness is one claim <phi, W> = sigma, where phi depends on the circuit and the challenges.
/// WHIR leaves the verifier to evaluate phi at a random point. This contract does that from a table of the
/// circuit, so no commitment to the circuit has to be opened. It has not been audited or optimised.
///
/// Cell (s, p) is row s of block p; a block holds one Poseidon2 permutation. The table, stored as contract code, has
/// 88 round constants, the coefficients, then the sparse forms: the Merkle paths' leaves, the product rows' A sides,
/// their B sides and their C sides, the linear rows, and last the runs of digits or bits in the linear rows that end
/// in them. rust/whir-spike/constraints/model.py writes it.
///
/// Constants multiply one cell that the first linear row fixes to 1. That keeps sigma, which the transcript needs
/// before WHIR starts, independent of the table. The next rows are the public inputs.
///
/// Three things repeat from block to block, so they have a closed form instead of entries in the table:
/// - the S-boxes of all 128 permutations;
/// - two Merkle paths of 32 levels, if the circuit has them. Level p hashes in block p, and its constraints are
///   product row p, product row 64 + p for its bit, and one linear row for each constant input;
/// - the input cells of the permutations after those. Their four linear rows each say what the inputs are equal to.
abstract contract WhirForms is WhirField {
    address internal immutable TABLE;
    // Poseidon2's internal matrix: all ones plus this diagonal.
    uint256 internal immutable D0;
    uint256 internal immutable D1;
    uint256 internal immutable D2;
    uint256 internal immutable D3;
    /// 16 bits each: coefficients, product rows, log2 of them, linear rows, digit rows, log2 of them, first
    /// S-box row, first input row, mask cells, first mask cell, the cell fixed to 1, public inputs, Merkle levels,
    /// permutations after those, linear rows with runs.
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
        uint256 ep; // eq table over blocks, at rho
        uint256 coefs; // coefficients
        uint256 es; // eq table over rows, at rho
        uint256 stream; // the next sparse form
        uint256 phi; // the result
        uint256 k; // what multiplies the cell fixed to 1
        uint256 w; // the next linear row's weight
        uint256 rc; // round constants
        uint256 ek; // eq table over S-boxes, at the sumcheck point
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
        uint256 levels = _f(12);
        if (levels != 0) _merkle(m, gam);
        _products(m, gam, 2 * levels);
        _linear(m, beta, levels);
        _masks(m, point, mulmod(m.g, eta, P));
        uint256 one = _f(10);
        uint256 cell = mulmod(_at(m.es + 32 * (one >> 7)), _at(m.ep + 32 * (one & 127)), P);
        return addmod(m.phi, mulmod(m.k, cell, P), P);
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

    /// The S-boxes, whose inputs and outputs have weights 1 and gamma.
    function _poseidon(M memory m, uint256 pair, uint256 gam) internal view {
        uint256 box = m.es + 32 * _f(6);
        m.k = _inner(m.ek, m.rc, 88);
        m.phi = mulmod(pair, _walk(m.ek, box, gam), P);
        // From here on, a permutation's last four rows stand for its four outputs.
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
            box := add(box, 2688)
            let a, b, c, e := ext(mload(box), mload(add(box, 32)), mload(add(box, 64)), mload(add(box, 96)))
            mstore(box, a)
            mstore(add(box, 32), b)
            mstore(add(box, 64), c)
            mstore(add(box, 96), e)
        }
    }

    /// The sum over S-boxes of ek times the S-box's input plus gam times its output. Inputs are linear in the cells,
    /// so one pass over the rounds with es in place of the cells gives it. The input rows follow the S-boxes'.
    function _walk(uint256 ek, uint256 box, uint256 gam) internal view returns (uint256 acc) {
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
            let a, b, c, e :=
                ext(
                    mload(add(box, 2816)),
                    mload(add(box, 2848)),
                    mload(add(box, 2880)),
                    mload(add(box, 2912))
                )
            for { let last := 0 } 1 { last := 1 } {
                for { let until := add(box, 512) } lt(box, until) { box := add(box, 128) } {
                    let x := a
                    a := mload(box)
                    acc := addmod(acc, mulmod(mload(ek), add(x, mulmod(gam, a, P)), P), P)
                    x := b
                    b := mload(add(box, 32))
                    acc := addmod(acc, mulmod(mload(add(ek, 32)), add(x, mulmod(gam, b, P)), P), P)
                    x := c
                    c := mload(add(box, 64))
                    acc := addmod(acc, mulmod(mload(add(ek, 64)), add(x, mulmod(gam, c, P)), P), P)
                    x := e
                    e := mload(add(box, 96))
                    acc := addmod(acc, mulmod(mload(add(ek, 96)), add(x, mulmod(gam, e, P)), P), P)
                    a, b, c, e := ext(a, b, c, e)
                    ek := add(ek, 128)
                }
                if last { break }
                for { let until := add(box, 1792) } lt(box, until) { box := add(box, 32) } {
                    let x := mload(box)
                    acc := addmod(acc, mulmod(mload(ek), add(a, mulmod(gam, x, P)), P), P)
                    ek := add(ek, 32)
                    let t := add(add(x, b), add(c, e))
                    a := addmod(t, mulmod(x, mload(d), P), P)
                    b := addmod(t, mulmod(b, mload(add(d, 32)), P), P)
                    c := addmod(t, mulmod(c, mload(add(d, 64)), P), P)
                    e := addmod(t, mulmod(e, mload(add(d, 96)), P), P)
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

    /// Read n sparse forms and add them to phi. Form i's weight is w step^i, or step times word i at `em` if that
    /// isn't 0. Leaves the weight after the last in m.w.
    function _forms(M memory m, uint256 n, uint256 em, uint256 w, uint256 step) internal pure {
        assembly {
            // Two of the tables' addresses in scratch space, to leave the stack to the loop.
            mstore(0, mload(m))
            mstore(32, mload(add(m, 32)))
            let es := mload(add(m, 64))
            let ptr := mload(add(m, 96))
            let acc := mload(add(m, 128))
            for {} n { n := sub(n, 1) } {
                if em {
                    w := mulmod(mload(em), step, P)
                    em := add(em, 32)
                }
                let h := byte(0, mload(ptr))
                ptr := add(ptr, 1)
                if gt(h, 0x7f) {
                    let k := add(m, 160)
                    mstore(
                        k,
                        addmod(mload(k), mulmod(w, mload(add(mload(32), shl(5, shr(240, mload(ptr))))), P), P)
                    )
                    ptr := add(ptr, 2)
                    h := and(h, 0x7f)
                }
                if h {
                    let sum := 0
                    for { h := add(ptr, mul(3, h)) } 1 {} {
                        let t := shr(232, mload(ptr))
                        let v :=
                            mulmod(
                                mload(add(es, shl(5, shr(16, t)))),
                                mload(add(mload(0), and(shr(4, t), 0xfe0))),
                                P
                            )
                        t := and(t, 0x1ff)
                        if t { v := mulmod(v, mload(add(mload(32), shl(5, t))), P) }
                        sum := addmod(sum, v, P)
                        ptr := add(ptr, 3)
                        if iszero(lt(ptr, h)) { break }
                    }
                    acc := addmod(acc, mulmod(sum, w, P), P)
                }
                w := mulmod(w, step, P)
            }
            mstore(add(m, 96), ptr)
            mstore(add(m, 128), acc)
            mstore(add(m, 192), w)
        }
    }

    /// eq(x, p) eq(y, p) and eq(x, p) eq(y, p - 1), summed over the levels p of both paths. The coordinates of x and y
    /// are the path, then the level's five bits. From the lowest bit, p - 1 becomes p by flipping ones until it
    /// meets a zero. Also returns eq(x, level 0) without the path.
    function _levels(uint256 x, uint256 y) internal pure returns (uint256 same, uint256 below, uint256 low) {
        assembly {
            let carry := 1
            same := 1
            low := 1
            for { let i := 160 } i { i := sub(i, 32) } {
                let u := mload(add(x, i))
                let v := mload(add(y, i))
                let uv := mulmod(u, v, P)
                let up := addmod(u, sub(P, uv), P) // u (1 - v)
                let down := addmod(v, sub(P, uv), P) // (1 - u) v
                let e := addmod(1, sub(P, addmod(up, down, P)), P)
                same := mulmod(same, e, P)
                below := addmod(mulmod(below, e, P), mulmod(carry, up, P), P)
                carry := mulmod(carry, down, P)
                low := mulmod(low, addmod(1, sub(P, u), P), P)
            }
            let u := mload(x)
            let v := mload(y)
            let uv := mulmod(u, v, P)
            let e := addmod(addmod(1, addmod(uv, uv, P), P), sub(mul(2, P), add(u, v)), P)
            same := mulmod(same, e, P)
            below := mulmod(below, e, P)
        }
    }

    /// Level p's two products, with the node below it being the first output of block p - 1 or a path's leaf:
    ///   bit (left + right - 2 node) = left - node, so that (left, right) is the node and a sibling, in bit's order
    ///   bit (bit - 1) = 0
    /// The table starts with the two leaves.
    function _merkle(M memory m, uint256 gam) internal view {
        L memory l;
        uint256 x = m.end - 7 * 32;
        l.bools = _at(x);
        l.select = _not(l.bools);
        (l.same, l.below, l.low) = _levels(x + 32, m.rp + 32);
        l.w = _not(_at(x - 32));
        l.g4 = mulmod(m.g, gam, P);
        l.g5 = mulmod(l.g4, gam, P);
        l.node = P - mulmod(l.select, addmod(addmod(l.g4, l.g4, P), l.g5, P), P);
        _pairs(m, l);
        uint256 first = mulmod(mulmod(l.low, l.w, P), l.node, P);
        uint256 second = mulmod(first, _at(x + 32), P);
        _forms(m, 1, 0, addmod(first, P - second, P), 0);
        _forms(m, 1, 0, second, 0);
    }

    struct L {
        uint256 same; // what _levels returns
        uint256 below;
        uint256 low;
        uint256 w; // selects the first 128 product rows
        uint256 bools; // of those, the bits' rows
        uint256 select; // and the pairs'
        uint256 g4; // powers of gamma
        uint256 g5;
        uint256 node; // what multiplies the nodes
    }

    /// The levels' rows apart from the leaves.
    function _pairs(M memory m, L memory l) internal view {
        // The bits times the cell fixed to 1.
        uint256 x = mulmod(l.g4, l.bools, P);
        m.k = addmod(m.k, P - mulmod(l.w, x, P), P);
        uint256 acc = mulmod(addmod(m.g, x, P), _at(m.es + 32 * _f(4)), P);
        uint256 inp = m.es + 32 * _f(7);
        x = mulmod(l.g4, addmod(_at(inp + 32), _at(inp + 64), P), P);
        x = addmod(x, mulmod(l.g5, _at(inp + 32), P), P);
        acc = mulmod(addmod(acc, mulmod(l.select, x, P), P), l.same, P);
        x = mulmod(l.below, _at(m.es + 32 * (_f(6) + 84)), P);
        acc = addmod(acc, mulmod(l.node, x, P), P);
        // The levels are the first 64 blocks.
        x = mulmod(l.w, _not(_at(m.rp)), P);
        m.phi = addmod(m.phi, mulmod(acc, x, P), P);
    }

    /// 1 - x
    function _not(uint256 x) internal pure returns (uint256) {
        return addmod(1, P - x, P);
    }

    function _at(uint256 ptr) internal pure returns (uint256 x) {
        assembly { x := mload(ptr) }
    }

    /// The first and the last input of every level's permutation are the table's coefficients 1 and 2. Row j of the
    /// 128 has weight w beta^j.
    function _constants(M memory m, uint256 w, uint256 beta) internal view {
        uint256 cells = addmod(1, P - _at(m.rp), P);
        uint256 all = 1;
        // Over the bits of p, from the lowest: beta^j splits into beta^(2^b).
        for (uint256 y = m.rp + 6 * 32; y != m.rp; y -= 32) {
            uint256 v = _at(y);
            cells = mulmod(cells, addmod(1, mulmod(v, addmod(beta, P - 1, P), P), P), P);
            all = mulmod(all, addmod(1, beta, P), P);
            beta = mulmod(beta, beta, P);
        }
        uint256 inp = m.es + 32 * _f(7);
        uint256 sum = addmod(_at(inp), mulmod(beta, _at(inp + 96), P), P);
        m.phi = addmod(m.phi, mulmod(w, mulmod(cells, sum, P), P), P);
        sum = addmod(_at(m.coefs + 32), mulmod(beta, _at(m.coefs + 64), P), P);
        m.k = addmod(m.k, P - mulmod(w, mulmod(all, sum, P), P), P);
        m.w = mulmod(w, mulmod(beta, beta, P), P);
    }

    /// The product rows in the table, `first` and up. first is 0, or 128 of 256.
    function _products(M memory m, uint256 gam, uint256 first) internal view {
        uint256 rows = _f(1) - first;
        uint256 bits;
        while (rows > 1 << bits) ++bits;
        // eq over the rows that exist: the coordinates above `bits` are 0, or 1 for the one that selects 128 and up.
        uint256 from = m.end - 32 * bits;
        uint256 g = m.g;
        for (uint256 r = m.end - 32 * _f(2); r != from; r += 32) {
            g = mulmod(g, first != 0 && r == m.end - 8 * 32 ? _at(r) : _not(_at(r)), P);
        }
        uint256 em = _weights(from, bits);
        _forms(m, rows, em, 0, g);
        g = mulmod(g, gam, P);
        _forms(m, rows, em, 0, g);
        _forms(m, rows, em, 0, mulmod(g, gam, P));
        g = mulmod(m.g, m.g, P);
        m.g = g; // gamma^6
        m.w = mulmod(g, gam, P);
    }

    function _linear(M memory m, uint256 beta, uint256 levels) internal view {
        uint256 known = 1 + _f(11);
        uint256 ranged = _f(14);
        _forms(m, known, 0, m.w, beta);
        if (levels != 0) _constants(m, m.w, beta);
        _wires(m, beta, levels, _f(13));
        _forms(m, _f(3) - 2 * levels - known - ranged, 0, m.w, beta);
        uint256 w = m.w;
        _forms(m, ranged, 0, w, beta);
        // Digits in base 4, then a Merkle index's bits.
        uint256 spread = _spread(m.rp, 4);
        _spread(m.rp, 2);
        _runs(m, ranged, w, beta, spread);
    }

    /// The input cells of n permutations from block `first` on. Four rows for each say that its inputs are equal to
    /// the forms in the table.
    function _wires(M memory m, uint256 beta, uint256 first, uint256 n) internal view {
        uint256 inp = m.es + 32 * _f(7);
        uint256 ep = m.ep + 32 * first;
        uint256 w = m.w;
        uint256 acc;
        assembly {
            let row := mload(add(inp, 96))
            row := addmod(mulmod(row, beta, P), mload(add(inp, 64)), P)
            row := addmod(mulmod(row, beta, P), mload(add(inp, 32)), P)
            row := addmod(mulmod(row, beta, P), mload(inp), P)
            beta := mulmod(beta, beta, P)
            beta := mulmod(beta, beta, P)
            for { let p := add(ep, shl(5, n)) } gt(p, ep) {} {
                p := sub(p, 32)
                acc := addmod(mulmod(acc, beta, P), mload(p), P)
            }
            acc := mulmod(mulmod(acc, row, P), w, P)
        }
        m.phi = addmod(m.phi, P - acc, P);
    }

    /// What the index bits inside a run of 2^k cells contribute when its weights are f^j, for k = 0 to 7: the product
    /// of 1 - r + r f^(2^b) over those bits b.
    function _spread(uint256 rp, uint256 f) internal pure returns (uint256 to) {
        assembly {
            to := mload(0x40)
            mstore(0x40, add(to, 256))
            mstore(to, 1)
            let d := 1
            for { let e := 32 } lt(e, 256) { e := add(e, 32) } {
                d := mulmod(d, addmod(1, mulmod(mload(add(rp, sub(224, e))), sub(f, 1), P), P), P)
                mstore(add(to, e), d)
                f := mul(f, f)
            }
        }
    }

    /// The runs of n linear rows, the first of which has weight w. A run's weights f^j factor over the index bits.
    function _runs(M memory m, uint256 n, uint256 w, uint256 beta, uint256 spread) internal pure {
        assembly {
            let ep := mload(m)
            let coefs := mload(add(m, 32))
            let es := mload(add(m, 64))
            let ptr := mload(add(m, 96))
            let acc := mload(add(m, 128))
            for {} n {} {
                // the first cell: 16 bits, last of its row: 1, base 2: 4, log2 of the length: 3, the coefficient: 16
                let v := shr(216, mload(ptr))
                ptr := add(ptr, 5)
                let x := mulmod(w, mload(add(coefs, shl(5, and(v, 0xffff)))), P)
                x := mulmod(x, mload(add(es, shl(5, shr(31, v)))), P)
                x := mulmod(x, mload(add(spread, and(shr(11, v), 0x1e0))), P)
                // All of the run's blocks: one node of the tree that ends in ep.
                let node := shr(and(shr(16, v), 7), or(128, and(shr(24, v), 127)))
                x := mulmod(x, mload(add(sub(ep, 4096), shl(5, node))), P)
                acc := addmod(acc, x, P)
                if and(v, 0x800000) {
                    w := mulmod(w, beta, P)
                    n := sub(n, 1)
                }
            }
            mstore(add(m, 96), ptr)
            mstore(add(m, 128), acc)
        }
    }

    /// The sumcheck's mask polynomial: g0, then five coefficients per variable, all in one row.
    function _masks(M memory m, uint256 point, uint256 w) internal view {
        uint256 ep = m.ep;
        uint256 end = m.end;
        w = mulmod(w, _at(m.es + 32 * (_f(9) >> 7)), P);
        uint256 acc;
        assembly {
            acc := mload(ep)
            for {} lt(point, end) { point := add(point, 32) } {
                let x := mload(point)
                let y := mulmod(mload(add(ep, 160)), x, P)
                y := mulmod(addmod(y, mload(add(ep, 128)), P), x, P)
                y := mulmod(addmod(y, mload(add(ep, 96)), P), x, P)
                y := mulmod(addmod(y, mload(add(ep, 64)), P), x, P)
                y := mulmod(addmod(y, mload(add(ep, 32)), P), x, P)
                acc := addmod(acc, y, P)
                ep := add(ep, 160)
            }
        }
        m.phi = addmod(m.phi, mulmod(acc, w, P), P);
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
