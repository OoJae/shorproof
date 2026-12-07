// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

/// @dev Role markers: Pool's constructor checks each emergency contract reports the role it is
///      wired into, so swapped or duplicated addresses cannot go live.
bytes32 constant ROLE_VERIFIER_REGISTRY = keccak256("shorproof.verifier-registry.v1");
bytes32 constant ROLE_CANARIES = keccak256("shorproof.canaries.v1");
bytes32 constant ROLE_HATCH = keccak256("shorproof.hatch.v1");

/// @notice The slice of Pool v1 that the emergency contracts (VerifierRegistry, Canaries, Hatch)
///         read or call. Pool is the single source of truth for owner, guardian and hatch state.
interface IPoolEmergency {
    function owner() external view returns (address);
    function guardian() external view returns (address);
    /// @dev 0 until the hatch triggers; never reset afterwards.
    function hatchTriggeredAt() external view returns (uint48);
    /// @dev The note-tree root frozen at the trigger (0 before).
    function hatchRoot() external view returns (uint256);
    function nullifierSpent(uint256 nullifier) external view returns (bool);
    function assets(address token)
        external
        view
        returns (bool listed, bool shieldEnabled, uint128 cap, uint112 accounted);
    /// @dev Only the Canaries contract; triggers the hatch at once (idempotent).
    function triggerHatchFromCanary() external;
    /// @dev Only the Hatch contract, only after the trigger.
    function hatchPayout(address token, address to, uint256 amount) external;
}

/// @notice Every emergency contract is bound to exactly one pool at construction and reports its
///         role; Pool's constructor checks both, so a mis-wired deployment cannot go live.
interface IPoolBound {
    function pool() external view returns (address);
    function ROLE() external view returns (bytes32);
}
