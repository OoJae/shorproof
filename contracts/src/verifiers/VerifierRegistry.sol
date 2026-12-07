// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {IVerifier} from "../interfaces/IVerifier.sol";
import {IPoolEmergency, ROLE_VERIFIER_REGISTRY} from "../interfaces/IPoolEmergency.sol";

/// @title Timelocked verifier slots (one registry per pool)
/// @notice Each circuit has a slot keyed by a `bytes32` id. Genesis verifiers are fixed in the
///         constructor; every later change is `propose` → wait `MIN_DELAY` → `execute`, so users
///         always see a new verifier at least 14 days before it can verify anything, and can leave.
/// @dev    UNAUDITED. Testnet only.
///         Guarantees: MIN_DELAY is a constant and nothing can shorten or skip it; the guardian can
///         only cancel; nothing changes once the pool's hatch has triggered.
///         Does NOT guarantee that an executed verifier is correct: the owner picks it, and the
///         14-day window is the users' (and guardian's) chance to review and react.
///         A proposal can be executed only within [eta, eta + GRACE_PERIOD]; a stale one must be
///         proposed again, which restarts the 14 days.
///
///         SAME RELATION ONLY: a slot may only be swapped for a verifier of the same relation (same
///         keys, note, commitment, nullifier and Merkle derivations; same public-input layout). The
///         immutable Hatch re-derives notes and nullifiers with those exact formulas, and the Pool's
///         nullifier set assumes them. Changing any derivation needs a new Pool (and Hatch), not a
///         registry swap: otherwise hatch claims and double-spend protection silently diverge.
///         Owner, guardian and hatch state are read live from the bound pool, so ownership
///         transfers and guardian changes on the pool apply here too.
contract VerifierRegistry {
    bytes32 public constant JOINSPLIT = "JOINSPLIT";
    bytes32 public constant SWAP = "SWAP";
    bytes32 public constant AGENT_SWAP = "AGENT_SWAP";
    uint256 public constant MIN_DELAY = 14 days;
    uint256 public constant GRACE_PERIOD = 7 days;
    bytes32 public constant ROLE = ROLE_VERIFIER_REGISTRY;

    struct Proposal {
        address verifier;
        uint64 eta; // 0 = nothing pending
    }

    /// @notice The pool this registry serves (owner/guardian/hatch source). Fixed forever.
    address public immutable pool;
    mapping(bytes32 id => address) public verifierOf;
    mapping(bytes32 id => Proposal) public proposals;

    event VerifierSet(bytes32 indexed id, address indexed verifier);
    event VerifierProposed(bytes32 indexed id, address indexed verifier, uint256 eta);
    event VerifierProposalCancelled(bytes32 indexed id, address indexed verifier, address by);

    error NotOwner();
    error NotOwnerOrGuardian();
    error HatchTriggered();
    error NoVerifier(bytes32 id);
    error NotAContract();
    error LengthMismatch();
    error DuplicateId();
    error ProposalPending();
    error NoProposal();
    error TooEarly();
    error ProposalExpired();

    modifier onlyOwner() {
        if (msg.sender != IPoolEmergency(pool).owner()) revert NotOwner();
        _;
    }

    modifier notHatched() {
        if (IPoolEmergency(pool).hatchTriggeredAt() != 0) revert HatchTriggered();
        _;
    }

    /// @param pool_ The pool's (predicted) address; Pool's constructor checks `pool() == this`.
    constructor(address pool_, bytes32[] memory ids, address[] memory verifiers) {
        if (ids.length != verifiers.length) revert LengthMismatch();
        pool = pool_;
        for (uint256 i; i < ids.length; ++i) {
            if (verifiers[i].code.length == 0) revert NotAContract();
            if (verifierOf[ids[i]] != address(0)) revert DuplicateId();
            verifierOf[ids[i]] = verifiers[i];
            emit VerifierSet(ids[i], verifiers[i]);
        }
    }

    /// @notice The live verifier for `id`; reverts if the slot is empty (so an unset circuit can
    ///         never "verify" by calling address(0)).
    function verifier(bytes32 id) external view returns (IVerifier v) {
        v = IVerifier(verifierOf[id]);
        if (address(v) == address(0)) revert NoVerifier(id);
    }

    /// @notice Queue `newVerifier` for slot `id` (new slots too). One live proposal per slot: a
    ///         replacement needs an explicit `cancel` first (or the old one to have expired), so the
    ///         clock is never silently reset.
    function propose(bytes32 id, address newVerifier) external onlyOwner notHatched {
        if (newVerifier.code.length == 0) revert NotAContract();
        uint256 pending = proposals[id].eta;
        if (pending != 0 && block.timestamp <= pending + GRACE_PERIOD) revert ProposalPending();
        uint256 eta = block.timestamp + MIN_DELAY;
        proposals[id] = Proposal({verifier: newVerifier, eta: uint64(eta)});
        emit VerifierProposed(id, newVerifier, eta);
    }

    /// @notice Install the pending verifier once `MIN_DELAY` has fully elapsed and before it expires
    ///         (`eta + GRACE_PERIOD`). Never after the hatch.
    function execute(bytes32 id) external onlyOwner notHatched {
        Proposal memory p = proposals[id];
        if (p.eta == 0) revert NoProposal();
        if (block.timestamp < p.eta) revert TooEarly();
        if (block.timestamp > p.eta + GRACE_PERIOD) revert ProposalExpired();
        delete proposals[id];
        verifierOf[id] = p.verifier;
        emit VerifierSet(id, p.verifier);
    }

    /// @notice Drop a pending proposal. Owner or guardian (restrict-only: it can only keep the
    ///         current verifier in place).
    function cancel(bytes32 id) external {
        IPoolEmergency p_ = IPoolEmergency(pool);
        if (msg.sender != p_.owner() && msg.sender != p_.guardian()) revert NotOwnerOrGuardian();
        Proposal memory p = proposals[id];
        if (p.eta == 0) revert NoProposal();
        delete proposals[id];
        emit VerifierProposalCancelled(id, p.verifier, msg.sender);
    }
}
