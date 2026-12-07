// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {Test, console2} from "forge-std/Test.sol";
import {Poseidon2} from "../src/hash/Poseidon2.sol";
import {MerkleZeros} from "../src/tree/MerkleZeros.sol";
import {TreeHarness} from "./TreeHarness.sol";

/// Solidity must reproduce vectors/shorproof-v1.json exactly (Noir, TS and Python already do).
contract Poseidon2VectorsTest is Test {
    string json;

    function setUp() public {
        json = vm.readFile("../vectors/shorproof-v1.json");
    }

    function test_permutation() public view {
        uint256[] memory i = vm.parseJsonUintArray(json, ".permutation.input");
        uint256[] memory o = vm.parseJsonUintArray(json, ".permutation.output");
        (uint256 a, uint256 b, uint256 c, uint256 d) = Poseidon2.permute(i[0], i[1], i[2], i[3]);
        assertEq(a, o[0]);
        assertEq(b, o[1]);
        assertEq(c, o[2]);
        assertEq(d, o[3]);
    }

    function test_spongeHashes() public view {
        for (uint256 k; k < 4; ++k) {
            string memory key = string.concat(".hash[", vm.toString(k), "]");
            uint256[] memory input = vm.parseJsonUintArray(json, string.concat(key, ".input"));
            uint256 expected = vm.parseJsonUint(json, string.concat(key, ".output"));
            assertEq(Poseidon2.hash(input), expected, "generic hash");
            if (input.length == 2) assertEq(Poseidon2.hash2(input[0], input[1]), expected, "hash2");
            if (input.length == 3) assertEq(Poseidon2.hash3(input[0], input[1], input[2]), expected, "hash3");
            if (input.length == 4) assertEq(Poseidon2.hash4(input[0], input[1], input[2], input[3]), expected, "hash4");
        }
    }

    function test_noteCommitmentAndNullifier() public view {
        uint256 cm = Poseidon2.hash4(
            0x53500004,
            vm.parseJsonUint(json, ".note.partial"),
            vm.parseJsonUint(json, ".note.asset"),
            vm.parseJsonUint(json, ".note.value")
        );
        assertEq(cm, vm.parseJsonUint(json, ".note.cm"));
        uint256 nf = Poseidon2.hash4(0x53500005, vm.parseJsonUint(json, ".note.nk"), cm, vm.parseJsonUint(json, ".note.position"));
        assertEq(nf, vm.parseJsonUint(json, ".note.nullifier"));
    }

    function test_zeros() public view {
        uint256[] memory z = vm.parseJsonUintArray(json, ".zeros");
        assertEq(z.length, 33);
        for (uint256 i; i <= 32; ++i) assertEq(MerkleZeros.zero(i), z[i]);
    }

    function test_treeRootsMatchReference() public {
        TreeHarness t = new TreeHarness();
        uint256[] memory z = vm.parseJsonUintArray(json, ".zeros");
        assertEq(t.currentRoot(), z[32], "empty root");
        assertTrue(t.isKnownRoot(z[32]));
        uint256[] memory leaves = vm.parseJsonUintArray(json, ".tree.leaves");
        uint256[] memory roots = vm.parseJsonUintArray(json, ".tree.roots_after_each_insert");
        for (uint256 i; i < leaves.length; ++i) {
            assertEq(t.insert(leaves[i]), roots[i]);
        }
        // batch insert lands on the same root
        TreeHarness t2 = new TreeHarness();
        assertEq(t2.insertMany(leaves), roots[roots.length - 1]);
    }

    function test_rootHistoryEvictsOldRoots() public {
        TreeHarness t = new TreeHarness();
        uint256 first = t.insert(1);
        for (uint256 i; i < 1024; ++i) t.insert(i + 2);
        assertFalse(t.isKnownRoot(first), "evicted after 1024 newer roots");
        assertTrue(t.isKnownRoot(t.currentRoot()));
    }

    function test_gas() public {
        uint256 g = gasleft();
        Poseidon2.permute(1, 2, 3, 4);
        console2.log("permute gas:", g - gasleft());
        TreeHarness t = new TreeHarness();
        t.insert(1); // warm up storage
        g = gasleft();
        t.insert(2);
        console2.log("insert + root update gas:", g - gasleft());
    }
}
