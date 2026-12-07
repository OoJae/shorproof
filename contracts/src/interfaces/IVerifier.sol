// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

/// @notice Interface of the bb-generated ZK UltraHonk verifiers (reverts or returns false on failure).
interface IVerifier {
    function verify(bytes calldata proof, bytes32[] calldata publicInputs) external view returns (bool);
}
