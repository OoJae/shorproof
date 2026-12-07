// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {Poseidon2} from "../hash/Poseidon2.sol";
import {MerkleZeros} from "./MerkleZeros.sol";

/// @title Append-only Poseidon2 note tree (depth 32) with a bounded root history.
/// @notice Roots are only ever computed here, on-chain; proofs can never introduce a root.
///         Insertion follows the eth2 deposit-contract "branch" algorithm: one SSTORE and
///         (amortised) ~1 hash per leaf, then one 32-hash root update per transaction.
abstract contract PoseidonMerkleTree {
    uint256 public constant TREE_DEPTH = 32;
    uint256 public constant ROOT_HISTORY_SIZE = 1024;
    uint256 internal constant T_NODE = 0x53500006;

    /// @dev branch[h] = left sibling waiting at height h (only meaningful where it's needed).
    uint256[TREE_DEPTH] private _branch;
    uint256 public nextLeafIndex;
    uint256 public currentRoot;

    uint256[ROOT_HISTORY_SIZE] private _rootRing;
    uint256 private _rootRingPos;
    mapping(uint256 root => bool) private _knownRoot;

    event RootUpdated(uint256 indexed root, uint256 nextLeafIndex);

    error TreeFull();

    constructor() {
        _recordRoot(MerkleZeros.zero(TREE_DEPTH));
    }

    function isKnownRoot(uint256 root) public view returns (bool) {
        return root != 0 && _knownRoot[root];
    }

    /// @dev Appends a leaf; call `_updateRoot()` once after all of a transaction's inserts.
    function _insertLeaf(uint256 leaf) internal returns (uint256 index) {
        index = nextLeafIndex;
        if (index >= 2 ** TREE_DEPTH) revert TreeFull();
        uint256 size = index + 1;
        uint256 node = leaf;
        for (uint256 h; h < TREE_DEPTH; ++h) {
            if (size & 1 == 1) {
                _branch[h] = node;
                break;
            }
            node = Poseidon2.hash3(T_NODE, _branch[h], node);
            size >>= 1;
        }
        nextLeafIndex = index + 1;
    }

    function _updateRoot() internal returns (uint256 root) {
        uint256 size = nextLeafIndex;
        uint256 node; // empty leaf
        for (uint256 h; h < TREE_DEPTH; ++h) {
            if (size & 1 == 1) {
                node = Poseidon2.hash3(T_NODE, _branch[h], node);
            } else {
                node = Poseidon2.hash3(T_NODE, node, MerkleZeros.zero(h));
            }
            size >>= 1;
        }
        _recordRoot(node);
        return node;
    }

    function _recordRoot(uint256 root) private {
        uint256 pos = _rootRingPos;
        uint256 evicted = _rootRing[pos];
        if (evicted != 0) delete _knownRoot[evicted];
        _rootRing[pos] = root;
        _knownRoot[root] = true;
        _rootRingPos = (pos + 1) % ROOT_HISTORY_SIZE;
        currentRoot = root;
        emit RootUpdated(root, nextLeafIndex);
    }
}
