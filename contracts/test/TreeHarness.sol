// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {PoseidonMerkleTree} from "../src/tree/PoseidonMerkleTree.sol";

contract TreeHarness is PoseidonMerkleTree {
    function insert(uint256 leaf) external returns (uint256 root) {
        _insertLeaf(leaf);
        root = _updateRoot();
    }

    function insertMany(uint256[] calldata leaves) external returns (uint256 root) {
        for (uint256 i; i < leaves.length; ++i) _insertLeaf(leaves[i]);
        root = _updateRoot();
    }
}
