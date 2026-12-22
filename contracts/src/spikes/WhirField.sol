// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

/// @notice What the WHIR spike contracts share: BN254's scalar field and tables of eq. SPIKE ONLY.
abstract contract WhirField {
    uint256 internal constant P =
        21888242871839275222246405745257275088548364400416034343698204186575808495617;

    /// A new contract whose code is one STOP byte and then `blob`, to be read back with extcodecopy.
    function _deployData(bytes memory blob) internal returns (address a) {
        bytes memory init = abi.encodePacked(hex"61", uint16(blob.length + 1), hex"80600a3d393df300", blob);
        assembly { a := create(0, add(init, 32), mload(init)) }
        require(a != address(0), "data");
    }

    /// eq(r, b) for every b in {0,1}^k, first coordinate most significant. r and the result point at words. Right
    /// before the result is the rest of the tree it is the leaves of: node 1 is the root, and node 2i + b has node
    /// i's value times r_j or 1 - r_j. So the sum over an aligned run of 2^l entries is entry (2^k + start) >> l.
    function _weights(uint256 r, uint256 k) internal pure returns (uint256 w) {
        assembly {
            let from := add(mload(0x40), 32)
            w := add(from, sub(shl(add(k, 5), 1), 32))
            mstore(0x40, add(w, shl(add(k, 5), 1)))
            mstore(from, 1)
            if k {
                let x := mload(r)
                let to := add(from, 96)
                from := add(from, 32)
                mstore(from, addmod(1, sub(P, x), P))
                mstore(add(from, 32), x)
                // Two nodes at a time.
                for { let end := add(r, shl(5, k)) } 1 {} {
                    r := add(r, 32)
                    if iszero(lt(r, end)) { break }
                    x := mload(r)
                    for { let until := to } lt(from, until) { from := add(from, 64) } {
                        let v := mload(from)
                        let hi := mulmod(v, x, P)
                        mstore(to, addmod(v, sub(P, hi), P))
                        mstore(add(to, 32), hi)
                        v := mload(add(from, 32))
                        hi := mulmod(v, x, P)
                        mstore(add(to, 64), addmod(v, sub(P, hi), P))
                        mstore(add(to, 96), hi)
                        to := add(to, 128)
                    }
                }
            }
        }
    }
}
