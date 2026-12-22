// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {WhirForms} from "./WhirConstraintForms.sol";
import {WhirOpening} from "./WhirSpikeVerifier.sol";

/// @title WhirCircuitVerifier
/// @notice SPIKE ONLY, never wire into a pool. Verifies complete hash-based proofs of a compiled Noir circuit: the
/// constraint argument of docs/spikes/CONSTRAINTS.md over a WHIR opening, with keccak256 as the only hash. It has
/// not been audited, and its zero-knowledge argument has not been reviewed.
///
/// The proofs come from rust/whir-spike/prover. The committed vector is the witness W followed by a random twin R of
/// the same length. In the order of the transcript:
///
///   statement (circuit digest, public inputs), commitment -> tau, lambda
///   mask sum G                                            -> eta
///   each round: coefficients 1 to 5 of a polynomial p     -> the next coordinate of the point
///   the values of the S-box inputs and outputs, the digits and the products' three sides at the point
///                                                         -> gamma, beta
///   sigma' = <phi, R>                                     -> x, which batches WHIR's two claims
///
/// and then WHIR, for <phi, W> + x <phi, R> = sigma + x sigma'.
contract WhirCircuitVerifier is WhirOpening, WhirForms {
    /// Binds the transcript to the circuit's table.
    bytes32 public immutable DIGEST;

    /// The argument's challenges.
    struct Argument {
        uint256 point; // in memory, one word per round
        uint256 rounds;
        uint256 eta;
        uint256 gamma;
        uint256 beta;
    }

    constructor(
        bytes32 session,
        Code[] memory codes,
        bytes memory table,
        uint256[4] memory diag,
        uint256 shape
    ) WhirOpening(session, codes) WhirForms(table, diag, shape) {
        DIGEST = keccak256(abi.encode(diag, shape, keccak256(table)));
        // The table's rows end with the inputs, one free row and three rows of padding, and a row has 2^7 cells.
        // One more variable chooses between the witness and its twin.
        if (codes[0].fold < 4) revert BadParameters();
        if (_f(7) + 8 != 1 << (VARIABLES - 8) || _f(6) + 88 != _f(7)) revert BadParameters();
        uint256 rounds = (_f(8) - 1) / 5;
        if (rounds < 14 || rounds > 24 || _f(8) != 5 * rounds + 1) revert BadParameters();
        if (_f(2) > rounds || _f(5) + 7 > rounds) revert BadParameters();
        // Two Merkle paths or none. Theirs are 128 of 256 product rows, and the rest start right after them.
        uint256 levels = _f(12);
        if (levels != 0 && (levels != 64 || _f(2) != 8 || _f(0) < 3)) revert BadParameters();
        if (_f(1) <= 2 * levels || _f(1) > 1 << _f(2) || levels + _f(13) > 128) revert BadParameters();
        if (_f(3) < 1 + _f(11) + 2 * levels + 4 * _f(13) + _f(14)) revert BadParameters();
        // With 16 slots: no Merkle paths, 16 permutations at a time, and the shared product rows after the slots'
        // start at a multiple of their number rounded up to a power of two. The table starts with a slot's linear rows.
        uint256 slots = _f(15);
        if (slots != 0) {
            if (levels != 0 || _f(13) % 16 != 0 || 16 * slots > _f(1)) revert BadParameters();
            uint256 shared = _f(1) - 16 * slots;
            uint256 bits;
            while (shared > 1 << bits) ++bits;
            if ((16 * slots) % (1 << bits) != 0) revert BadParameters();
            uint256 at = 32 * (88 + _f(0));
            if (table.length < at + 2) revert BadParameters();
            uint256 own = 16 * (uint256(uint8(table[at])) + uint8(table[at + 1]));
            if (_f(3) < 1 + _f(11) + 4 * _f(13) + _f(14) + own) revert BadParameters();
        }
        // The mask's cells, at most 5 * 24 + 1, are in one row.
        if (_f(9) & 127 != 0) revert BadParameters();
    }

    /// @notice Reverts unless the proof shows that the prover knows a witness of the circuit with these public
    /// inputs. Inputs have to be below the field's modulus.
    function verify(uint256[] calldata inputs, bytes calldata narg, bytes calldata hints) external view {
        _verify(inputs, narg, hints);
    }

    function _verify(uint256[] calldata inputs, bytes calldata narg, bytes calldata hints) internal view {
        if (inputs.length != _f(11) || narg.length < 32) revert Malformed();
        S memory s;
        Argument memory a;
        uint256 x = _claims(s, _argue(s, a, inputs, narg));
        uint256 vector = _open(s, narg, hints);

        // The claimed form at the folding challenges: phi on both halves, the second weighted by x.
        uint256 r = s.r;
        uint256 form;
        assembly { form := mload(r) }
        form = addmod(1, mulmod(form, addmod(x, P - 1, P), P), P);
        form = mulmod(form, _phi(a.point, a.rounds, a.gamma, a.beta, a.eta, r + 32, VARIABLES - 1), P);
        form = addmod(form, _queryForms(s), P);
        if (mulmod(vector, form, P) != s.sum) revert FinalClaim();
    }

    /// The constraint sumcheck. Returns sigma, what <phi, W> has to be.
    function _argue(S memory s, Argument memory a, uint256[] calldata inputs, bytes calldata narg)
        internal
        view
        returns (uint256 sigma)
    {
        uint256 n = a.rounds = (_f(8) - 1) / 5;
        _start(s, narg, inputs.length + 16);
        _statement(s, inputs, narg, 64 * (n + 1));
        uint256 tau = _alloc(n);
        for (uint256 i; i < n; ++i) {
            _store(tau, i, _challenge(s.squeezed + 64 * i));
        }
        uint256 lambda = _challenge(s.squeezed + 64 * n);

        uint256 claim = _element(s);
        _squeeze(s, 64);
        a.eta = _challenge(s.squeezed);
        claim = mulmod(claim, a.eta, P);
        a.point = _alloc(n);
        for (uint256 i; i < n; ++i) {
            claim = _argumentRound(s, claim, tau + 32 * i, a.point + 32 * i);
        }

        uint256[6] memory v;
        for (uint256 i; i < 6; ++i) {
            v[i] = _element(s);
        }
        _squeeze(s, 128);
        a.gamma = _challenge(s.squeezed);
        a.beta = _challenge(s.squeezed + 64);
        // The sumcheck ends in claim = constraints(v) + eta * mask. Rather than have the prover send the mask's
        // value, ask WHIR for the one that makes this true.
        claim = addmod(claim, P - _constraints(v, lambda), P);
        sigma = _sigma(v, claim, a, inputs);
    }

    /// Absorb the session, the statement and the commitment, and squeeze n bytes.
    function _statement(S memory s, uint256[] calldata inputs, bytes calldata narg, uint256 n) internal view {
        uint256 at = s.buf + 168;
        uint256 start = at;
        bytes memory head = abi.encodePacked(SESSION, bytes4(_le32(32 + 32 * inputs.length)), DIGEST);
        assembly {
            mcopy(at, add(head, 32), 68)
            at := add(at, 68)
        }
        for (uint256 i; i < inputs.length; ++i) {
            uint256 x = inputs[i];
            // x and x + P would be the same statement: a nullifier could be spent twice.
            if (x >= P) revert NotInField();
            _store(at, i, _reverse(x));
        }
        at += 32 * inputs.length;
        assembly { mstore(at, calldataload(narg.offset)) }
        _hash(s, at + 32 - start, n);
    }

    /// One round: p's coefficients 1 to 5 are in the proof, and (1 - tau) p(0) + tau p(1) = claim gives
    /// coefficient 0. Returns p at the round's challenge, which goes to `to`.
    function _argumentRound(S memory s, uint256 claim, uint256 tau, uint256 to)
        internal
        pure
        returns (uint256)
    {
        uint256[5] memory c;
        uint256 sum;
        for (uint256 i; i < 5; ++i) {
            uint256 x = c[i] = _element(s);
            sum = addmod(sum, x, P);
        }
        _squeeze(s, 64);
        uint256 r = _challenge(s.squeezed);
        assembly {
            mstore(to, r)
            let acc := 0
            for { let e := 160 } e {} {
                e := sub(e, 32)
                acc := mulmod(addmod(acc, mload(add(c, e)), P), r, P)
            }
            claim := addmod(addmod(claim, sub(P, mulmod(mload(tau), sum, P)), P), acc, P)
        }
        return claim;
    }

    /// in^5 - out + lambda d (d - 1) (d - 2) (d - 3) + lambda^2 (a b - c)
    function _constraints(uint256[6] memory v, uint256 lambda) internal pure returns (uint256 t) {
        assembly {
            let x := mload(v)
            let d := mload(add(v, 64))
            t := addmod(mulmod(mload(add(v, 96)), mload(add(v, 128)), P), sub(P, mload(add(v, 160))), P)
            let q := mulmod(d, addmod(d, sub(P, 1), P), P)
            q := mulmod(q, mulmod(addmod(d, sub(P, 2), P), addmod(d, sub(P, 3), P), P), P)
            t := mulmod(addmod(mulmod(t, lambda, P), q, P), lambda, P)
            let y := mulmod(x, x, P)
            y := mulmod(mulmod(y, y, P), x, P)
            t := addmod(addmod(t, y, P), sub(P, mload(add(v, 32))), P)
        }
    }

    /// sum_i gamma^i v_i + gamma^6 mask + gamma^7 (1 + beta (inputs_0 + beta (...))): the rows with a known value
    /// are the cell fixed to 1 and the public inputs.
    function _sigma(uint256[6] memory v, uint256 mask, Argument memory a, uint256[] calldata inputs)
        internal
        pure
        returns (uint256 acc)
    {
        (uint256 gamma, uint256 beta) = (a.gamma, a.beta);
        for (uint256 i = inputs.length; i != 0;) {
            acc = mulmod(addmod(acc, inputs[--i], P), beta, P);
        }
        acc = addmod(mulmod(addmod(acc, 1, P), gamma, P), mask, P);
        for (uint256 i = 6; i != 0;) {
            acc = addmod(mulmod(acc, gamma, P), v[--i], P);
        }
    }

    /// Read the twin's claim, absorb both claims the way the reference does, and draw the challenge that batches
    /// them: U64(2) | form 0 | form 1 | U64(2) | sigma | sigma'. A form is only named, since the transcript
    /// already fixes what phi is computed from.
    function _claims(S memory s, uint256 sigma) internal pure returns (uint256 x) {
        bytes32 raw;
        uint256 off = s.np;
        assembly { raw := calldataload(off) }
        uint256 twin = _element(s);
        bytes memory name = abi.encodePacked(_le64(8 + 13 + 8), _le64(13), "shorproof/phi");
        bytes memory data =
            abi.encodePacked(raw, _le64(2), name, _le64(0), name, _le64(1), _le64(2), _reverse(sigma), raw);
        uint256 to = s.buf + 168;
        assembly { mcopy(to, add(data, 32), mload(data)) }
        s.mark = s.np;
        _hash(s, data.length, 64);
        x = _challenge(s.squeezed);
        s.sum = addmod(sigma, mulmod(x, twin, P), P);
    }

    function _le32(uint256 x) internal pure returns (uint32) {
        return uint32(_reverse(x) >> 224);
    }
}
