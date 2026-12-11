// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {Test, console2} from "forge-std/Test.sol";
import {FriSpikeVerifier} from "../src/spikes/FriSpikeVerifier.sol";

/// Spike: real proofs from rust/fri-spike (docs/spikes/HASH_VERIFIER.md). Regenerate the fixtures
/// with rust/fri-spike/run.sh.
contract FriSpikeVerifierTest is Test {
    FriSpikeVerifier internal v;
    address internal noop;

    function setUp() public {
        v = new FriSpikeVerifier();
        address a;
        // Runtime: PUSH1 1, PUSH1 0, MSTORE, PUSH1 32, PUSH1 0, RETURN (returns abi-encoded true).
        bytes memory noopInit = hex"6960016000526020600060f3600052600a6016f3";
        assembly {
            a := create(0, add(noopInit, 32), mload(noopInit))
        }
        noop = a;
    }

    function _load(string memory name) internal view returns (bytes memory) {
        return vm.parseBytes(vm.readLine(string.concat("test/fixtures/fri-spike/", name, ".hex")));
    }

    /// Verifies the proof and logs its size, execution gas, and what a transaction would pay on
    /// Robinhood Chain: 21,000 + max(16 gas per nonzero calldata byte + execution, 40 per byte),
    /// the EIP-7623 floor (measured on testnet, docs/spikes/HASH_VERIFIER.md).
    function _measure(string memory name) internal {
        bytes memory proof = _load(name);
        bytes memory data = abi.encodeCall(FriSpikeVerifier.verify, (proof));
        uint256 tokens;
        for (uint256 i; i < data.length; ++i) {
            tokens += data[i] == 0 ? 1 : 4;
        }
        console2.log(name);
        console2.log("  proof bytes / calldata bytes", proof.length, data.length);
        _run(data, tokens);
    }

    function _run(bytes memory data, uint256 tokens) internal {
        // Baseline: the same call to a contract that returns `true` at once. What the harness
        // spends around a large call (copying calldata in and out of the test's memory) is not
        // part of verification.
        uint256 g = gasleft();
        (bool ok, bytes memory ret) = noop.call(data);
        uint256 base = g - gasleft();
        g = gasleft();
        (ok, ret) = address(v).call(data);
        uint256 exec = g - gasleft() - base;
        assertTrue(ok, "verify reverted");
        assertTrue(abi.decode(ret, (bool)));
        uint256 standard = 21_000 + 4 * tokens + exec;
        uint256 floor = 21_000 + 10 * tokens;
        console2.log("  execution gas", exec);
        console2.log("  tx gas: standard / floor / charged", standard, floor, standard > floor ? standard : floor);
    }

    function test_tiny() public {
        _measure("tiny");
    }

    function test_js14_w32_r6_a8() public {
        _measure("js14_w32_r6_a8");
    }

    function test_js14_w32_r6_a16() public {
        _measure("js14_w32_r6_a16");
    }

    function test_js14_w32_r6_a8_g24() public {
        _measure("js14_w32_r6_a8_g24");
    }

    function test_js14_w32_r7_a8_g24() public {
        _measure("js14_w32_r7_a8_g24");
    }

    function test_js14_w8_r6_a8() public {
        _measure("js14_w8_r6_a8");
    }

    function test_js14_w32_r6_a8_128() public {
        _measure("js14_w32_r6_a8_128");
    }

    function test_ml17_w1_r6_a8() public {
        _measure("ml17_w1_r6_a8");
    }

    function test_ml17_w1_r6_a8_g24() public {
        _measure("ml17_w1_r6_a8_g24");
    }

    function test_ml17_w1_r8_a8_g24() public {
        _measure("ml17_w1_r8_a8_g24");
    }

    function test_ml17_w1_r6_a8_128() public {
        _measure("ml17_w1_r6_a8_128");
    }

    function _flip(bytes memory p, uint256 at) internal pure returns (bytes memory q) {
        q = bytes.concat(p);
        q[at] = bytes1(uint8(q[at]) ^ 0x01);
    }

    /// Any flipped byte must be rejected: header, roots, out-of-domain values, final polynomial,
    /// nonce, trace rows, Merkle siblings and coset values. Offsets are spread over the proof.
    function test_tiny_rejectsTampering() public {
        bytes memory proof = _load("tiny");
        // header byte, trace root, an out-of-domain value, a layer root or the final polynomial,
        // the nonce, a trace row, trace Merkle siblings, layer-0 cosets, layer-0 Merkle, a deeper
        // layer, and the last two places.
        uint256[] memory at = new uint256[](12);
        at[0] = 31;
        at[1] = 63;
        at[2] = 100;
        at[3] = 300;
        at[4] = 543;
        at[5] = 600;
        at[6] = 6100;
        at[7] = 17000;
        at[8] = 25000;
        at[9] = 40000;
        at[10] = proof.length - 40;
        at[11] = proof.length - 1;
        for (uint256 i; i < at.length; ++i) {
            bytes memory data = abi.encodeCall(FriSpikeVerifier.verify, (_flip(proof, at[i])));
            (bool ok,) = address(v).call(data);
            assertFalse(ok, string.concat("tampered byte accepted at ", vm.toString(at[i])));
        }
    }

    function test_tiny_rejectsTruncationAndTrailingData() public {
        bytes memory proof = _load("tiny");
        bytes memory shorter = new bytes(proof.length - 32);
        for (uint256 i; i < shorter.length; ++i) {
            shorter[i] = proof[i];
        }
        (bool ok,) = address(v).call(abi.encodeCall(FriSpikeVerifier.verify, (shorter)));
        assertFalse(ok, "truncated proof accepted");
        (ok,) = address(v).call(abi.encodeCall(FriSpikeVerifier.verify, (bytes.concat(proof, bytes32(0)))));
        assertFalse(ok, "trailing data accepted");
    }
}
