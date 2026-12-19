// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

/// @notice What the WHIR spike contracts share: BN254's scalar field and tables of eq. SPIKE ONLY.
abstract contract WhirField {
    uint256 internal constant P =
        21888242871839275222246405745257275088548364400416034343698204186575808495617;

    /// eq(r, b) for every b in {0,1}^k, first coordinate most significant. r and the result point at words.
    function _weights(uint256 r, uint256 k) internal pure returns (uint256 w) {
        assembly {
            w := mload(0x40)
            mstore(0x40, add(w, shl(add(k, 5), 1)))
            mstore(w, 1)
            let len := 32
            for { let j := 0 } lt(j, k) { j := add(j, 1) } {
                let x := mload(add(r, shl(5, j)))
                // Split each entry in two, from the end so that nothing is overwritten early.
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
}
