// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {console2} from "forge-std/Test.sol";
import {WhirCircuitVerifier} from "../src/spikes/WhirCircuitVerifier.sol";
import {WhirOpening} from "../src/spikes/WhirSpikeVerifier.sol";
import {WhirFixture} from "./helpers/WhirFixture.sol";

/// Spike: complete hash-based proofs of the circuits (docs/spikes/CONSTRAINTS.md). Regenerate the fixtures with
/// rust/whir-spike/prover/run.sh.
contract WhirCircuitVerifierTest is WhirFixture {
    uint256 internal constant P =
        21888242871839275222246405745257275088548364400416034343698204186575808495617;

    struct Fixture {
        WhirCircuitVerifier v;
        uint256[] inputs;
        bytes narg;
        bytes hints;
    }

    function _load(string memory circuit, string memory name) internal returns (Fixture memory f) {
        string memory json = vm.readFile(string.concat("test/fixtures/whir-circuit/", name, ".json"));
        Table memory t = _table(circuit);
        f.v = new WhirCircuitVerifier(
            vm.parseJsonBytes32(json, ".session"), _codes(json), t.blob, t.diag, t.shape
        );
        f.inputs = vm.parseJsonUintArray(json, ".inputs");
        f.narg = vm.parseJsonBytes(json, ".narg");
        f.hints = vm.parseJsonBytes(json, ".hints");
    }

    function _call(Fixture memory f) internal view returns (bool ok, bytes memory ret) {
        return address(f.v).staticcall(abi.encodeCall(f.v.verify, (f.inputs, f.narg, f.hints)));
    }

    function _accepts(Fixture memory f) internal view {
        (bool ok,) = _call(f);
        assertTrue(ok, "valid proof rejected");
    }

    function _rejects(Fixture memory f, string memory what) internal view {
        (bool ok,) = _call(f);
        assertFalse(ok, string.concat("accepted: ", what));
    }

    function _rejectsWith(Fixture memory f, bytes4 err, string memory what) internal view {
        (bool ok, bytes memory ret) = _call(f);
        assertFalse(ok, string.concat("accepted: ", what));
        assertEq(bytes4(ret), err, what);
    }

    /// Flip the lowest bit of every `step`-th byte, one at a time.
    function _sweep(Fixture memory f, bytes memory part, uint256 from, uint256 step, string memory what)
        internal
        view
    {
        for (uint256 i = from; i < part.length; i += step) {
            uint256 free;
            assembly { free := mload(0x40) }
            part[i] ^= 0x01;
            (bool ok,) = _call(f);
            if (ok) revert(string.concat("accepted: ", what, " byte ", vm.toString(i)));
            part[i] ^= 0x01;
            assembly { mstore(0x40, free) }
        }
        _accepts(f);
    }

    function _resize(bytes memory b, uint256 len) internal pure returns (bytes memory c) {
        c = new bytes(len);
        for (uint256 i; i < len && i < b.length; ++i) {
            c[i] = b[i];
        }
    }

    // ---------------------------------------------------------------- acceptance and gas

    function _measure(string memory circuit, string memory name) internal {
        Fixture memory f = _load(circuit, name);
        _accepts(f);
        bytes memory data = abi.encodeCall(f.v.verify, (f.inputs, f.narg, f.hints));
        console2.log(name);
        console2.log(
            "  proof bytes / calldata bytes / verifier code",
            f.narg.length + f.hints.length,
            data.length,
            address(f.v).code.length
        );
        _charge(address(f.v), data);
    }

    function test_gas_joinsplit() public {
        _measure("joinsplit", "joinsplit");
    }

    /// Another transfer on the same table: two agent notes back to their owner, nothing leaves the pool.
    function test_gas_joinsplitMerge() public {
        _measure("joinsplit", "joinsplit_merge");
    }

    function test_gas_swap() public {
        _measure("swap", "swap");
    }

    function test_gas_order() public {
        _measure("order", "order");
    }

    function test_gas_batch() public {
        _measure("batch", "batch");
    }

    // ---------------------------------------------------------------- dishonest provers

    /// Every hash, nonce and opening is in order, and the prover departs from honesty in one place. All of it has to
    /// surface in the last equation.
    function test_rejectsDishonestProvers() public {
        string[23] memory lies = [
            "sbox", // one S-box output
            "digit", // a range-check digit of 4
            "product", // one product
            "run", // a digit that doesn't match its value
            "wire_0", // a permutation of something else
            "wire_89",
            "pair_5", // a Merkle level that hashes its pair in the other order
            "pair_40",
            "bit_5", // a path bit that matches neither its pair nor the index
            "bit_63",
            "one", // the cell that constants multiply
            "input_0", // an honest witness under another root
            "input_6", // and under another public amount
            "round_0", // sumcheck messages
            "round_34",
            "round_69",
            "value_0", // the six values at the end of the sumcheck
            "value_1",
            "value_2",
            "value_3",
            "value_4",
            "value_5",
            "twin" // the twin's claim
        ];
        for (uint256 i; i < lies.length; ++i) {
            Fixture memory f = _load("joinsplit", string.concat("lie_", lies[i]));
            _rejectsWith(f, WhirOpening.FinalClaim.selector, lies[i]);
        }
    }

    /// Batch's table lists slot 0's constraints once for all 16 orders. Lies in another slot's rows.
    function test_rejectsDishonestProversOnBatch() public {
        string[6] memory lies = [
            "slotrun_9", // a range-check digit in slot 9's rows
            "side_601", // slot 9's product row 37
            "wire_41", // slot 9's permutation 2 of something else
            "digit", // a digit of 4 among the free ones
            "input_20", // slot 9's order
            "input_3" // a total of the batch
        ];
        for (uint256 i; i < lies.length; ++i) {
            Fixture memory f = _load("batch", string.concat("batch_lie_", lies[i]));
            _rejectsWith(f, WhirOpening.FinalClaim.selector, lies[i]);
        }
    }

    // ---------------------------------------------------------------- statement

    function test_rejectsOtherPublicInputs() public {
        Fixture memory f = _load("joinsplit", "joinsplit");
        assertEq(f.inputs.length, 9);
        for (uint256 i; i < f.inputs.length; ++i) {
            uint256 x = f.inputs[i];
            f.inputs[i] = addmod(x, 1, P);
            _rejects(f, "input + 1");
            f.inputs[i] = 0;
            _rejects(f, "input = 0");
            // The same field element, and for a nullifier a second way to spend.
            f.inputs[i] = x + P;
            _rejectsWith(f, WhirOpening.NotInField.selector, "input + P");
            f.inputs[i] = x;
        }
        (f.inputs[1], f.inputs[2]) = (f.inputs[2], f.inputs[1]);
        _rejects(f, "swapped nullifiers");
        (f.inputs[1], f.inputs[2]) = (f.inputs[2], f.inputs[1]);
        _accepts(f);
    }

    function test_rejectsWrongNumberOfInputs() public {
        Fixture memory f = _load("joinsplit", "low");
        uint256[] memory inputs = f.inputs;
        f.inputs = new uint256[](8);
        for (uint256 i; i < 8; ++i) {
            f.inputs[i] = inputs[i];
        }
        _rejectsWith(f, WhirOpening.Malformed.selector, "8 inputs");
        f.inputs = new uint256[](10);
        for (uint256 i; i < 9; ++i) {
            f.inputs[i] = inputs[i];
        }
        _rejectsWith(f, WhirOpening.Malformed.selector, "10 inputs");
    }

    /// Two valid proofs on one verifier: neither holds for the other's statement, and their parts don't mix.
    function test_rejectsProofOfAnotherTransfer() public {
        Fixture memory a = _load("joinsplit", "joinsplit");
        Fixture memory b = _load("joinsplit", "joinsplit_merge");
        assertEq(a.v.DIGEST(), b.v.DIGEST(), "one circuit");
        b.v = a.v;
        _accepts(b);
        (a.inputs, b.inputs) = (b.inputs, a.inputs);
        _rejects(a, "the other transfer's inputs");
        _rejects(b, "the other transfer's inputs");
        (a.inputs, b.inputs) = (b.inputs, a.inputs);
        (a.hints, b.hints) = (b.hints, a.hints);
        _rejects(a, "the other proof's openings");
        _rejects(b, "the other proof's openings");
    }

    /// A proof is bound to its circuit's table, every byte of it, and to the proof system's parameters.
    function test_rejectsOtherCircuits() public {
        string memory json = vm.readFile("test/fixtures/whir-circuit/low.json");
        Fixture memory f = _load("joinsplit", "low");
        bytes32 session = vm.parseJsonBytes32(json, ".session");
        Table memory t = _table("joinsplit");
        WhirCircuitVerifier honest = f.v;
        // A round constant, the coefficient 1, a Merkle level's constant input, the first form, the last run.
        uint256 forms = 32 * (88 + (t.shape & 0xffff));
        uint256[5] memory at = [uint256(31), 88 * 32 + 31, 89 * 32 + 31, forms + 3, t.blob.length - 1];
        for (uint256 i; i < at.length; ++i) {
            t.blob[at[i]] ^= 0x01;
            f.v = new WhirCircuitVerifier(session, _codes(json), t.blob, t.diag, t.shape);
            assertTrue(f.v.DIGEST() != honest.DIGEST());
            _rejects(f, "another table");
            t.blob[at[i]] ^= 0x01;
        }
        t.diag[3] ^= 1;
        f.v = new WhirCircuitVerifier(session, _codes(json), t.blob, t.diag, t.shape);
        _rejects(f, "another Poseidon2");
        t.diag[3] ^= 1;
        f.v = new WhirCircuitVerifier(session ^ bytes32(uint256(1)), _codes(json), t.blob, t.diag, t.shape);
        _rejects(f, "another session");
        f.v = new WhirCircuitVerifier(session, _codes(json), t.blob, t.diag, t.shape);
        _accepts(f);
    }

    // ---------------------------------------------------------------- tampering

    /// Several bytes of every message. WHIR_SWEEP_STEP=1 with a higher --gas-limit tries them all.
    function test_rejectsTampering_narg_low() public {
        Fixture memory f = _load("joinsplit", "low");
        _sweep(f, f.narg, 0, vm.envOr("WHIR_SWEEP_STEP", uint256(5)), "narg");
    }

    function test_rejectsTampering_hints_low() public {
        Fixture memory f = _load("joinsplit", "low");
        _sweep(f, f.hints, 0, vm.envOr("WHIR_SWEEP_STEP", uint256(37)), "hints");
    }

    function test_rejectsTampering_full() public {
        Fixture memory f = _load("joinsplit", "joinsplit");
        _sweep(f, f.narg, 3, 31, "narg");
        _sweep(f, f.hints, 5, 1021, "hints");
    }

    function test_rejectsTruncatedAndExtended() public {
        Fixture memory f = _load("joinsplit", "low");
        (bytes memory narg, bytes memory hints) = (f.narg, f.hints);
        uint256[6] memory cut = [uint256(1), 8, 32, 64, narg.length - 32, narg.length];
        for (uint256 i; i < cut.length; ++i) {
            f.narg = _resize(narg, narg.length - cut[i]);
            _rejects(f, "short narg");
            f.narg = _resize(narg, narg.length + (i < 3 ? cut[i] : 33));
            _rejects(f, "long narg");
        }
        f.narg = narg;
        for (uint256 i; i < 4; ++i) {
            f.hints = _resize(hints, hints.length - cut[i]);
            _rejects(f, "short hints");
            f.hints = _resize(hints, hints.length + cut[i]);
            _rejects(f, "long hints");
        }
        f.hints = "";
        _rejects(f, "no hints");
        f.hints = hints;
        _accepts(f);
    }

    /// The argument's messages come right after the root: the mask's sum, 70 coefficients, six values, the twin's
    /// claim. Only reduced field elements count.
    function test_rejectsNonCanonicalElements() public {
        Fixture memory f = _load("joinsplit", "low");
        bytes memory narg = f.narg;
        for (uint256 i = 1; i <= 78; ++i) {
            uint256 x;
            assembly { x := mload(add(narg, shl(5, add(i, 1)))) }
            uint256 y = _swap(_swap(x) + P);
            assembly { mstore(add(narg, shl(5, add(i, 1))), y) }
            _rejectsWith(f, WhirOpening.NotInField.selector, "element + P");
            assembly { mstore(add(narg, shl(5, add(i, 1))), x) }
        }
        _accepts(f);
    }

    function _swap(uint256 x) internal pure returns (uint256 y) {
        for (uint256 i; i < 32; ++i) {
            y = (y << 8) | ((x >> (8 * i)) & 0xff);
        }
    }

    // ---------------------------------------------------------------- construction

    /// External, so that a reverting constructor does not end the test that expects it.
    function deploy(WhirOpening.Code[] memory codes, Table memory t) external {
        new WhirCircuitVerifier(0, codes, t.blob, t.diag, t.shape);
    }

    function _deploys(WhirOpening.Code[] memory codes, Table memory t) internal returns (bool ok) {
        bytes memory ret;
        (ok, ret) = address(this).call(abi.encodeCall(this.deploy, (codes, t)));
        if (!ok) assertEq(ret, abi.encodeWithSelector(WhirOpening.BadParameters.selector));
    }

    /// The shape with one field changed.
    function _with(uint256 shape, uint256 field, uint256 value) internal pure returns (uint256) {
        return (shape & ~(uint256(0xffff) << (16 * field))) | (value << (16 * field));
    }

    function test_constructorRejectsTablesThatDoNotFit() public {
        string memory json = vm.readFile("test/fixtures/whir-circuit/low.json");
        WhirOpening.Code[] memory codes = _codes(json);
        Table memory t = _table("joinsplit");
        assertTrue(_deploys(codes, t), "consistent");
        assertFalse(_deploys(codes, _table("batch")), "a table for a longer vector");
        uint256 shape = t.shape;
        // coefficients, products, log2 of them, linear rows, log2 of the digit rows, the first S-box and input rows, the
        // mask's cells, the first of them, Merkle levels, other permutations, linear rows with runs
        uint256[17] memory field = [uint256(0), 1, 1, 2, 2, 3, 5, 6, 7, 8, 8, 8, 9, 12, 12, 13, 14];
        uint256[17] memory value =
            [uint256(2), 128, 257, 9, 7, 249, 8, 33, 119, 66, 72, 126, 3201, 32, 128, 65, 18];
        for (uint256 i; i < field.length; ++i) {
            t.shape = _with(shape, field[i], value[i]);
            assertFalse(
                _deploys(codes, t), string.concat(vm.toString(field[i]), " = ", vm.toString(value[i]))
            );
        }
        // Enough linear rows for one permutation too many, and more product rows than the sumcheck has variables for.
        t.shape = _with(_with(shape, 3, 1000), 13, 64);
        assertTrue(_deploys(codes, t), "128 blocks");
        t.shape = _with(t.shape, 13, 65);
        assertFalse(_deploys(codes, t), "129 blocks");
        t.shape = _with(_with(shape, 12, 0), 2, 14);
        assertTrue(_deploys(codes, t), "2^14 product rows");
        t.shape = _with(t.shape, 2, 15);
        assertFalse(_deploys(codes, t), "2^15 product rows");
        // Slots, but with Merkle paths: 16 permutations after the levels, 8 slots of 16 product rows, and linear rows for
        // what the table's first two bytes would say the slots have.
        t.shape = _with(_with(shape, 13, 16), 3, 2000);
        assertTrue(_deploys(codes, t), "16 more permutations");
        t.shape = _with(t.shape, 15, 8);
        assertFalse(_deploys(codes, t), "slots with Merkle paths");
        t.shape = shape;
        codes[0].fold = 3;
        codes[0].logMessage = 12;
        codes[1].fold = 4;
        assertFalse(_deploys(codes, t), "first fold that splits the witness's columns");
    }

    function test_constructorRejectsSlotTablesThatDoNotFit() public {
        string memory json = vm.readFile("test/fixtures/whir-circuit/batch_lie_digit.json");
        WhirOpening.Code[] memory codes = _codes(json);
        Table memory t = _table("batch");
        uint256 shape = t.shape;
        assertTrue(_deploys(codes, t), "consistent");
        // Shared product rows that don't start at a multiple of 8, more slot rows than product rows, Merkle paths,
        // permutations that aren't a multiple of 16
        uint256[5] memory field = [uint256(15), 15, 15, 12, 13];
        uint256[5] memory value = [uint256(57), 59, 60, 64, 88];
        for (uint256 i; i < field.length; ++i) {
            t.shape = _with(shape, field[i], value[i]);
            assertFalse(
                _deploys(codes, t), string.concat(vm.toString(field[i]), " = ", vm.toString(value[i]))
            );
        }
        // Linear rows for everything else and the slots' 16 x 21
        t.shape = _with(shape, 3, 780);
        assertTrue(_deploys(codes, t), "780 linear rows");
        t.shape = _with(shape, 3, 779);
        assertFalse(_deploys(codes, t), "779 linear rows");
        // A table that ends before the slots' two numbers
        t.shape = shape;
        bytes memory blob = t.blob;
        assembly { mstore(blob, add(mul(32, add(88, and(shape, 0xffff))), 1)) }
        assertFalse(_deploys(codes, t), "short table");
    }
}
