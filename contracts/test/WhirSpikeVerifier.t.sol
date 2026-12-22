// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {Test, console2} from "forge-std/Test.sol";
import {WhirOpening, WhirSpikeVerifier} from "../src/spikes/WhirSpikeVerifier.sol";

/// Spike: WHIR openings made by the reference prover (docs/spikes/WHIR.md). Regenerate the fixtures with
/// rust/whir-spike/sol-fixtures/run.sh.
contract WhirSpikeVerifierTest is Test {
    uint256 internal constant P =
        21888242871839275222246405745257275088548364400416034343698204186575808495617;
    string internal constant RECOMMENDED = "v17_b128_r5_p20_s1";

    struct Fixture {
        WhirSpikeVerifier v;
        uint256[] point;
        uint256 value;
        bytes narg;
        bytes hints;
    }

    address internal noop;

    function setUp() public {
        address a;
        // Runtime: PUSH1 1, PUSH1 0, MSTORE, PUSH1 32, PUSH1 0, RETURN (returns one word).
        bytes memory noopInit = hex"6960016000526020600060f3600052600a6016f3";
        assembly {
            a := create(0, add(noopInit, 32), mload(noopInit))
        }
        noop = a;
    }

    // ---------------------------------------------------------------- helpers

    function _load(string memory name) internal returns (Fixture memory f) {
        string memory json = vm.readFile(string.concat("test/fixtures/whir-spike/", name, ".json"));
        uint256 n;
        while (vm.keyExistsJson(json, string.concat(".codes[", vm.toString(n), "]"))) ++n;
        WhirOpening.Code[] memory codes = new WhirOpening.Code[](n);
        for (uint256 i; i < n; ++i) {
            string memory at = string.concat(".codes[", vm.toString(i), "].");
            codes[i] = WhirOpening.Code({
                logDomain: uint8(vm.parseJsonUint(json, string.concat(at, "logDomain"))),
                logMessage: uint8(vm.parseJsonUint(json, string.concat(at, "logMessage"))),
                fold: uint8(vm.parseJsonUint(json, string.concat(at, "fold"))),
                queries: uint16(vm.parseJsonUint(json, string.concat(at, "queries"))),
                ood: uint8(vm.parseJsonUint(json, string.concat(at, "ood"))),
                sumcheckPow: uint64(vm.parseJsonUint(json, string.concat(at, "sumcheckPow"))),
                queryPow: uint64(vm.parseJsonUint(json, string.concat(at, "queryPow")))
            });
        }
        f.v = new WhirSpikeVerifier(vm.parseJsonBytes32(json, ".session"), codes);
        f.point = vm.parseJsonUintArray(json, ".point");
        f.value = vm.parseJsonUint(json, ".value");
        f.narg = vm.parseJsonBytes(json, ".narg");
        f.hints = vm.parseJsonBytes(json, ".hints");
    }

    function _call(Fixture memory f) internal view returns (bool ok, bytes memory ret) {
        return address(f.v).staticcall(abi.encodeCall(f.v.verify, (f.point, f.value, f.narg, f.hints)));
    }

    function _accepts(Fixture memory f) internal view {
        (bool ok, bytes memory ret) = _call(f);
        assertTrue(ok, "valid proof rejected");
        assertEq(abi.decode(ret, (bytes32)), bytes32(f.narg), "commitment");
    }

    function _rejects(Fixture memory f, string memory what) internal view {
        (bool ok,) = _call(f);
        assertFalse(ok, string.concat("accepted: ", what));
    }

    function _rejectsWith(Fixture memory f, bytes memory err) internal view {
        (bool ok, bytes memory ret) = _call(f);
        assertFalse(ok, "accepted");
        assertEq(ret, err, "revert reason");
    }

    /// Flip the lowest bit of every `step`-th byte, one at a time. A byte's lowest bit keeps most field
    /// elements canonical, so the rejection has to come from the protocol and not from the range check.
    function _sweep(Fixture memory f, bytes memory part, uint256 from, uint256 step, string memory what)
        internal
        view
    {
        for (uint256 i = from; i < part.length; i += step) {
            uint256 free;
            assembly {
                free := mload(0x40)
            }
            part[i] ^= 0x01;
            (bool ok,) = _call(f);
            if (ok) revert(string.concat("accepted: ", what, " byte ", vm.toString(i)));
            part[i] ^= 0x01;
            // Reuse the memory of each call's encoding.
            assembly {
                mstore(0x40, free)
            }
        }
        _accepts(f);
    }

    function _resize(bytes memory b, uint256 len) internal pure returns (bytes memory c) {
        c = new bytes(len);
        for (uint256 i; i < len && i < b.length; ++i) {
            c[i] = b[i];
        }
    }

    function _swap(uint256 x) internal pure returns (uint256 y) {
        for (uint256 i; i < 32; ++i) {
            y = (y << 8) | ((x >> (8 * i)) & 0xff);
        }
    }

    // ---------------------------------------------------------------- gas

    /// Verify and log sizes, execution gas, and what a transaction would pay on Robinhood Chain: 21,000 plus
    /// the larger of (16 gas per nonzero and 4 per zero calldata byte + execution) and the EIP-7623 floor (40
    /// and 10), measured on testnet in docs/spikes/HASH_VERIFIER.md.
    function _measure(string memory name) internal {
        Fixture memory f = _load(name);
        _accepts(f);
        bytes memory data = abi.encodeCall(f.v.verify, (f.point, f.value, f.narg, f.hints));
        uint256 tokens;
        for (uint256 i; i < data.length; ++i) {
            tokens += data[i] == 0 ? 1 : 4;
        }
        // Baseline: the same call to a contract that returns at once. What the harness spends around a large
        // call is not part of verification.
        (bool ok,) = noop.staticcall(data);
        uint256 g = gasleft();
        (ok,) = noop.staticcall(data);
        uint256 base = g - gasleft();
        address v = address(f.v);
        g = gasleft();
        (ok,) = v.staticcall(data);
        uint256 exec = g - gasleft() - base;
        assertTrue(ok);
        uint256 standard = 21_000 + 4 * tokens + exec;
        uint256 floor = 21_000 + 10 * tokens;
        console2.log(name);
        console2.log("  proof bytes / calldata bytes", f.narg.length + f.hints.length, data.length);
        console2.log("  execution gas", exec);
        console2.log(
            "  tx gas: standard / floor / charged", standard, floor, standard > floor ? standard : floor
        );
        // The point of the spike: verification is cheaper than the floor that the proof's size sets.
        assertLt(standard, floor, "execution exceeds the calldata floor");
    }

    function test_gas_recommended() public {
        _measure("v17_b128_r5_p20_s1");
        _measure("v17_b128_r5_p20_s2");
        _measure("v17_b128_r5_p20_s3");
    }

    function test_gas_rate64() public {
        _measure("v17_b128_r6_p24");
    }

    function test_gas_rate16() public {
        _measure("v17_b128_r4_p20");
    }

    function test_gas_100bits() public {
        _measure("v17_b100_r6_p20");
    }

    /// docs/spikes/CONSTRAINTS.md: a 2^14 (batch: 2^15) witness beside its random twin. Same layout as a vector
    /// twice as long whose first fold is one larger.
    function test_gas_withTwin() public {
        _measure("twin14_b128_r5_p20");
        _measure("twin14_b128_r6_p20");
        _measure("twin15_b128_r6_p20");
    }

    // ---------------------------------------------------------------- acceptance on other shapes

    function test_tiny() public {
        _accepts(_load("tiny"));
    }

    /// Rows of two and of four, which the verifier reads in their own steps.
    function test_smallFolds() public {
        _accepts(_load("fold1"));
        _accepts(_load("fold2"));
    }

    /// Every element of an opened row must be reduced, whichever step of the row loop reads it: rows of two, of four,
    /// and of eight (two steps of four).
    function test_rejectsNonCanonicalRowElements() public {
        string[3] memory names = ["fold1", "fold2", "tiny"];
        uint256[3] memory cols = [uint256(2), 4, 8];
        bytes memory err = abi.encodeWithSelector(WhirOpening.NotInField.selector);
        for (uint256 n; n < 3; ++n) {
            Fixture memory f = _load(names[n]);
            bytes memory hints = f.hints;
            for (uint256 e; e < cols[n]; ++e) {
                uint256 x;
                assembly { x := mload(add(hints, shl(5, add(e, 1)))) }
                assembly { mstore(add(hints, shl(5, add(e, 1))), add(x, P)) }
                _rejectsWith(f, err);
                assembly { mstore(add(hints, shl(5, add(e, 1))), x) }
            }
            _accepts(f);
        }
    }

    /// No folding rounds: the vector is sent in the clear at once.
    function test_flat() public {
        _accepts(_load("flat"));
    }

    /// The only shape here whose sumcheck steps are ground too.
    function test_sumcheckGrinding() public {
        Fixture memory f = _load("ground");
        _accepts(f);
        // Root, then the first step's two coefficients, then its nonce.
        f.narg[96] ^= 0x01;
        _rejectsWith(f, abi.encodeWithSelector(WhirOpening.Grinding.selector));
    }

    // ---------------------------------------------------------------- dishonest provers

    /// Every hash, nonce and opening is in order, only the claimed value is wrong.
    function test_rejectsFalseValue() public {
        _rejectsWith(_load("tiny_bad_value"), abi.encodeWithSelector(WhirOpening.FinalClaim.selector));
    }

    /// The prover commits to one vector and argues, consistently, about another.
    function test_rejectsVectorThatWasNotCommitted() public {
        _rejectsWith(_load("flat_bad_vector"), abi.encodeWithSelector(WhirOpening.FinalVector.selector));
    }

    /// The reference rejects a vector whose extension is zero at the last point, so this does too.
    function test_rejectsZeroVector() public {
        _rejectsWith(_load("flat_zero"), abi.encodeWithSelector(WhirOpening.FinalClaim.selector));
    }

    // ---------------------------------------------------------------- tampering

    function test_rejectsTampering_everyByte_flat() public {
        Fixture memory f = _load("flat");
        _sweep(f, f.narg, 0, 1, "narg");
        _sweep(f, f.hints, 0, 1, "hints");
    }

    function test_rejectsTampering_everyNargByte_tiny() public {
        Fixture memory f = _load("tiny");
        _sweep(f, f.narg, 0, 1, "narg");
    }

    function test_rejectsTampering_hints_tiny() public {
        Fixture memory f = _load("tiny");
        _sweep(f, f.hints, 0, vm.envOr("WHIR_SWEEP_STEP", uint256(13)), "hints");
    }

    /// Every message, opened row element and sibling gets one flipped byte over the three offsets.
    function test_rejectsTampering_recommended() public {
        Fixture memory f = _load(RECOMMENDED);
        _sweep(f, f.narg, 3, 31, "narg");
        _sweep(f, f.hints, 5, 1021, "hints");
    }

    /// Opened rows and siblings are caught by the Merkle root of the code they belong to.
    function test_tamperedHints_failAtTheirRoot() public {
        Fixture memory f = _load(RECOMMENDED);
        f.hints[0] ^= 0x01;
        _rejectsWith(f, abi.encodeWithSelector(WhirOpening.MerkleRoot.selector, 0));
        f.hints[0] ^= 0x01;
        uint256 firstSibling = 45 * 8 * 32;
        f.hints[firstSibling] ^= 0x01;
        _rejectsWith(f, abi.encodeWithSelector(WhirOpening.MerkleRoot.selector, 0));
        f.hints[firstSibling] ^= 0x01;
        f.hints[f.hints.length - 1] ^= 0x01;
        _rejectsWith(f, abi.encodeWithSelector(WhirOpening.MerkleRoot.selector, 4));
    }

    /// Queries are drawn with replacement. When a row comes up twice, both copies must be the committed one:
    /// otherwise a prover could put any value it likes in the second.
    function test_repeatedQueriesMustAgree() public {
        Fixture memory f = _load("ground");
        bytes memory hints = f.hints;
        bytes32 a;
        bytes32 b;
        assembly {
            a := keccak256(add(add(hints, 32), mul(13, 256)), 256)
            b := keccak256(add(add(hints, 32), mul(23, 256)), 256)
        }
        assertEq(a, b, "queries 13 and 23 of the first code hit the same row");
        _accepts(f);
        bytes memory err = abi.encodeWithSelector(WhirOpening.MerkleRoot.selector, 0);
        f.hints[13 * 256] ^= 0x01;
        _rejectsWith(f, err);
        f.hints[13 * 256] ^= 0x01;
        f.hints[23 * 256] ^= 0x01;
        _rejectsWith(f, err);
    }

    function test_rejectsWrongStatement() public {
        Fixture memory f = _load(RECOMMENDED);
        f.value = addmod(f.value, 1, P);
        _rejects(f, "value + 1");
        f.value = addmod(f.value, P - 1, P);
        for (uint256 i; i < f.point.length; ++i) {
            f.point[i] = addmod(f.point[i], 1, P);
            _rejects(f, "point coordinate + 1");
            f.point[i] = addmod(f.point[i], P - 1, P);
        }
        (f.point[0], f.point[1]) = (f.point[1], f.point[0]);
        _rejects(f, "swapped coordinates");
        (f.point[0], f.point[1]) = (f.point[1], f.point[0]);
        _accepts(f);
    }

    function test_rejectsProofOfAnotherCommitment() public {
        Fixture memory a = _load("v17_b128_r5_p20_s1");
        Fixture memory b = _load("v17_b128_r5_p20_s2");
        (bytes memory narg, bytes memory hints) = (a.narg, a.hints);
        (a.narg, a.hints) = (b.narg, b.hints);
        _rejects(a, "another seed's proof");
        a.narg = bytes.concat(bytes32(narg), _tail(b.narg));
        _rejects(a, "another seed's proof under this root");
        (a.narg, a.hints) = (narg, hints);
        _accepts(a);
    }

    function _tail(bytes memory b) internal pure returns (bytes memory c) {
        c = new bytes(b.length - 32);
        for (uint256 i; i < c.length; ++i) {
            c[i] = b[i + 32];
        }
    }

    /// The same proof with different parameters, or under another session, is another statement.
    function test_rejectsOtherParameters() public {
        Fixture memory f = _load("tiny");
        Fixture memory other = _load("tiny");
        WhirOpening.Code[] memory codes = new WhirOpening.Code[](1);
        codes[0] = WhirOpening.Code(14, 9, 0, 20, 0, type(uint64).max, type(uint64).max);
        other.v = new WhirSpikeVerifier(bytes32(0), codes);
        _rejects(other, "one unfolded code");
        _accepts(f);
    }

    function test_rejectsTruncatedAndExtended() public {
        Fixture memory f = _load("tiny");
        (bytes memory narg, bytes memory hints) = (f.narg, f.hints);
        uint256[5] memory cut = [uint256(1), 8, 32, 64, narg.length];
        for (uint256 i; i < cut.length; ++i) {
            f.narg = _resize(narg, narg.length - cut[i]);
            _rejects(f, "short narg");
        }
        f.narg = _resize(narg, narg.length + 1);
        _rejects(f, "long narg");
        f.narg = _resize(narg, narg.length + 32);
        _rejects(f, "long narg");
        f.narg = narg;
        for (uint256 i; i < 4; ++i) {
            f.hints = _resize(hints, hints.length - cut[i]);
            _rejects(f, "short hints");
        }
        f.hints = "";
        _rejects(f, "no hints");
        f.hints = _resize(hints, hints.length + 1);
        _rejects(f, "long hints");
        f.hints = _resize(hints, hints.length + 32);
        _rejects(f, "long hints");
        f.hints = hints;
        uint256[] memory point = f.point;
        f.point = new uint256[](point.length - 1);
        _rejectsWith(f, abi.encodeWithSelector(WhirOpening.Malformed.selector));
        f.point = point;
        _accepts(f);
    }

    /// x and x + P are the same field element. Only the reduced form is accepted, everywhere.
    function test_rejectsNonCanonicalElements() public {
        Fixture memory f = _load("flat");
        bytes memory err = abi.encodeWithSelector(WhirOpening.NotInField.selector);
        f.value += P;
        _rejectsWith(f, err);
        f.value -= P;
        f.point[2] += P;
        _rejectsWith(f, err);
        f.point[2] -= P;
        // The vector's elements follow the root.
        bytes memory narg = f.narg;
        uint256 x;
        assembly {
            x := mload(add(narg, 64))
        }
        x = _swap(_swap(x) + P);
        assembly {
            mstore(add(narg, 64), x)
        }
        _rejectsWith(f, err);
        x = _swap(_swap(x) - P);
        assembly {
            mstore(add(narg, 64), x)
        }
        // Opened rows come first in the hints, as big-endian words.
        bytes memory hints = f.hints;
        assembly {
            x := mload(add(hints, 32))
        }
        assembly {
            mstore(add(hints, 32), add(x, P))
        }
        _rejectsWith(f, err);
        assembly {
            mstore(add(hints, 32), x)
        }
        _accepts(f);
    }

    /// External, so that a reverting constructor does not end the test that expects it.
    function deploy(WhirOpening.Code[] memory codes) external {
        new WhirSpikeVerifier(0, codes);
    }

    function _deploys(WhirOpening.Code[] memory codes) internal returns (bool ok) {
        bytes memory ret;
        (ok, ret) = address(this).call(abi.encodeCall(this.deploy, (codes)));
        if (!ok) assertEq(ret, abi.encodeWithSelector(WhirOpening.BadParameters.selector));
    }

    /// n codes that follow from each other, each folding one variable.
    function _chain(uint8 n) internal pure returns (WhirOpening.Code[] memory codes) {
        codes = new WhirOpening.Code[](n);
        for (uint8 i; i < n; ++i) {
            codes[i] =
                WhirOpening.Code(20, n > i + 1 ? n - 1 - i : 1, 1, 1, 1, type(uint64).max, type(uint64).max);
        }
        (codes[n - 1].fold, codes[n - 1].ood) = (0, 0);
    }

    function test_constructorRejectsInconsistentCodes() public {
        uint64 max = type(uint64).max;
        assertFalse(_deploys(new WhirOpening.Code[](0)), "no codes");
        WhirOpening.Code[] memory codes = _chain(7);
        assertTrue(_deploys(codes), "seven codes");
        codes[0].fold = 8;
        assertTrue(_deploys(codes), "first fold of 8");
        codes[0].fold = 9;
        assertFalse(_deploys(codes), "first fold of 9");
        assertFalse(_deploys(_chain(8)), "too many codes");
        codes = new WhirOpening.Code[](2);
        codes[0] = WhirOpening.Code(8, 6, 3, 20, 1, max, max);
        codes[1] = WhirOpening.Code(9, 6, 0, 7, 0, max, max);
        assertTrue(_deploys(codes), "consistent");
        codes[1].logMessage = 3;
        assertFalse(_deploys(codes), "sizes that do not follow");
        codes[1].logMessage = 6;
        codes[1].queries = 0;
        assertFalse(_deploys(codes), "no queries");
        codes[1].queries = 513;
        assertFalse(_deploys(codes), "too many queries");
        codes[1].queries = 7;
        codes[1].logDomain = 6;
        assertFalse(_deploys(codes), "rate 1");
        codes[1].logDomain = 25;
        assertFalse(_deploys(codes), "domain too large");
        codes[1].logDomain = 9;
        codes[1].fold = 1;
        assertFalse(_deploys(codes), "last code folded");
        codes[1].fold = 0;
        codes[0].fold = 0;
        assertFalse(_deploys(codes), "round without a fold");
        codes[0].fold = 3;
        codes[0].ood = 0;
        assertFalse(_deploys(codes), "round without an out-of-domain point");
        codes[0].ood = 33;
        assertFalse(_deploys(codes), "too many out-of-domain points");
        codes[0].ood = 1;
        assertTrue(_deploys(codes), "consistent again");
    }
}
