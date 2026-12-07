// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {Poseidon2} from "./hash/Poseidon2.sol";
import {PoseidonMerkleTree} from "./tree/PoseidonMerkleTree.sol";
import {IVerifier} from "./interfaces/IVerifier.sol";
import {IERC20Minimal} from "./interfaces/IERC20Minimal.sol";
import {IPoolBound, ROLE_VERIFIER_REGISTRY, ROLE_CANARIES, ROLE_HATCH} from "./interfaces/IPoolEmergency.sol";
import {VerifierRegistry} from "./verifiers/VerifierRegistry.sol";
import {ISwapAdapter} from "./interfaces/ISwapAdapter.sol";

/// @title Shorproof shielded pool (v2: shield, joinsplit and private swaps behind the emergency layer)
/// @notice Notes are hash commitments in a Poseidon2 tree. Spending needs a ZK proof of knowledge of
///         a hash preimage (no ECDSA inside the pool). Amounts are RAW token units (`balanceOf`), which
///         stock splits never change; apps multiply by `uiMultiplier` only for display.
///
///         Emergency layer (see docs/EMERGENCY.md):
///         - Verifiers and the swap adapter live in a VerifierRegistry (14-day timelock) and are read
///           on every `transact` / `swap`.
///         - Swaps (docs/SWAP.md) go only through allowlisted routes (adding one waits LOOSEN_DELAY),
///           draw their input from the outflow bucket like a withdrawal, and complete the output
///           note on-chain from the measured amount, like a deposit.
///         - Per-asset TVL cap (deposits) and outflow token bucket (withdrawals + fees). Tightening
///           applies at once, loosening waits LOOSEN_DELAY and expires GRACE_PERIOD later if not
///           applied. The bucket can never be throttled below an exit floor tied to the asset's
///           ACCOUNTED balance (deposits minus outflows; direct transfers are ignored), so no
///           setting can freeze withdrawals and donations cannot inflate the floor.
///         - Guardian pause of shield + transact: at most MAX_PAUSE, then PAUSE_COOLDOWN of guaranteed
///           unpaused time before the next one.
///         - Hatch: owner-scheduled (HATCH_DELAY) or triggered at once by a canary claim. Irreversible:
///           shield, transact and verifier changes stop, the tree freezes at `hatchRoot`, and only the
///           Hatch contract can move funds out, via pure-Poseidon2 claims.
/// @dev    UNAUDITED. Testnet only. The owner can list assets, set limits, choose the guardian, swap
///         verifiers (14-day timelock) and schedule the hatch (14-day delay); it can never move funds.
///         Short of the hatch (which turns withdrawals into Hatch claims), no owner or guardian setting
///         freezes withdrawals: pauses are bounded with a cooldown, and the outflow bucket has an exit
///         floor. Delisting only stops new deposits. Does NOT protect against a malicious verifier once
///         its timelock has passed; the timelock is the users' window to leave.
contract Pool is PoseidonMerkleTree {
    uint256 internal constant P = Poseidon2.P;
    uint256 internal constant T_CM = 0x53500004;
    bytes32 public constant JOINSPLIT = "JOINSPLIT";
    bytes32 public constant SWAP = "SWAP";
    bytes32 public constant SWAP_ADAPTER = "SWAP_ADAPTER";
    /// @notice Ticket epochs are UTC days: agent policies allow so many swaps per epoch.
    uint256 public constant EPOCH = 1 days;

    /// @notice Longest single guardian pause.
    uint256 public constant MAX_PAUSE = 7 days;
    /// @notice Unpaused time guaranteed after every pause before the next one can start.
    uint256 public constant PAUSE_COOLDOWN = 7 days;
    /// @notice Owner-scheduled hatch delay.
    uint256 public constant HATCH_DELAY = 14 days;
    /// @notice Delay before any loosening of an asset's limits applies.
    uint256 public constant LOOSEN_DELAY = 2 days;
    /// @notice A queued loosening can be applied only within [eta, eta + GRACE_PERIOD]; after that it
    ///         must be queued again (which restarts LOOSEN_DELAY).
    uint256 public constant GRACE_PERIOD = 7 days;
    /// @notice Exit floor, with b = min(accounted, balanceOf(pool)): the outflow bucket always refills
    ///         at >= ceil(b / EXIT_FLOOR_PERIOD) per second and holds >= ceil(b * EXIT_FLOOR_BURST /
    ///         EXIT_FLOOR_PERIOD), whatever is configured (rounded up so it is never 0 while b > 0).
    uint256 public constant EXIT_FLOOR_PERIOD = 2 days;
    uint256 public constant EXIT_FLOOR_BURST = 1 hours;

    struct AssetConfig {
        bool listed; // ever listed: notes of this asset can always be spent/withdrawn
        bool shieldEnabled; // new deposits allowed
        uint128 cap; // max accounted balance (raw units) after a deposit
        uint112 accounted; // deposits received minus outflows (saturating at 0); ignores direct transfers
    }

    /// @notice Outflow token bucket parameters (raw units). Outflow = publicOut + fee of a transact.
    struct OutflowLimit {
        uint128 capacity; // bucket size
        uint128 refillPerSec;
    }

    struct Bucket {
        uint128 level; // as of `updatedAt` (lazily refilled)
        uint64 updatedAt;
    }

    /// @notice A queued loosening: the full target config, applied by `applyAssetChange` after `eta`.
    struct PendingAsset {
        uint128 cap;
        uint64 eta;
        bool shieldEnabled;
        uint128 capacity;
        uint128 refillPerSec;
    }

    /// @notice One joinsplit (2 in / 2 out). Field order mirrors circuits/joinsplit public inputs.
    struct Transaction {
        bytes proof;
        uint256 root;
        uint256[2] nullifiers;
        uint256[2] commitments;
        address token;
        uint128 publicOut; // unshielded to `recipient`
        uint128 fee; // paid to `relayer`
        address recipient;
        address relayer;
        uint64 deadline;
        bytes[2] encryptedOutputs; // note ciphertexts for the two outputs (bound via ext_hash)
    }

    /// @notice One private swap. Field order mirrors circuits/swap public inputs.
    struct SwapTx {
        bytes proof;
        uint256 root;
        uint256[2] nullifiers;
        uint256 changeCommitment; // change note in tokenIn
        uint256 changeHint; // change value + P2(T_SWAP_HINT, nk, nf_0): the key holder can open the change
        uint256 outPartial; // private half of the output note; completed with the measured amount
        address tokenIn;
        address tokenOut;
        uint128 amountIn;
        uint128 minAmountOut;
        uint128 fee; // in tokenIn, to `relayer`
        bytes route; // adapter route, e.g. abi.encode(PoolKey); must be allowlisted
        uint32 epoch; // block.timestamp / EPOCH
        uint256 ticket; // one-time per-epoch ticket
        address relayer;
        uint64 deadline;
    }

    VerifierRegistry public immutable registry;
    /// @notice The only address that may trigger the hatch without the delay (a proven canary break).
    address public immutable canaries;
    /// @notice The only address that may pay out after the hatch.
    address public immutable hatch;

    address public owner;
    address public pendingOwner;
    mapping(address token => AssetConfig) public assets;
    mapping(address token => OutflowLimit) public outflowLimits;
    mapping(address token => Bucket) public outflowBuckets;
    mapping(address token => PendingAsset) public pendingAssets;
    mapping(uint256 nullifier => bool) public nullifierSpent;
    mapping(uint256 ticket => bool) public ticketUsed;
    mapping(bytes32 routeId => bool) public routeAllowed;
    mapping(bytes32 routeId => uint64) public routeEta; // queued addition (0 = none)
    uint256 private _locked = 1;

    // One slot, read by every shield/transact.
    address public guardian;
    uint48 public pausedUntil; // paused while block.timestamp < pausedUntil
    uint48 public hatchTriggeredAt; // 0 = not triggered; never reset

    uint48 public hatchEta; // owner-scheduled hatch (0 = none)
    uint256 public hatchRoot; // currentRoot at the trigger, frozen forever

    event Shielded(
        uint256 indexed leafIndex,
        uint256 commitment,
        address indexed token,
        uint256 amount,
        uint256 partialNote,
        bytes encryptedNote
    );
    event Transacted(
        uint256 indexed firstLeafIndex,
        uint256[2] nullifiers,
        uint256[2] commitments,
        bytes[2] encryptedOutputs
    );
    event Unshielded(
        address indexed token, address indexed recipient, uint256 amount, address relayer, uint256 fee
    );
    /// @notice What a wallet needs to find a swap's two leaves (change at firstLeafIndex, output
    ///         at firstLeafIndex + 1): the spent nullifiers tell it the swap is its own; rho comes
    ///         from nk and nullifiers[0]; the change value from changeHint; the output value is amountOut.
    struct SwapRecord {
        uint256[2] nullifiers;
        uint256 changeCommitment;
        uint256 changeHint;
        uint256 outCommitment;
        uint256 amountIn;
        uint256 amountOut;
        address relayer;
        uint256 fee;
        uint256 ticket;
        bytes32 routeId;
    }

    event Swapped(
        uint256 indexed firstLeafIndex, address indexed tokenIn, address indexed tokenOut, SwapRecord swap
    );
    event RouteQueued(bytes32 indexed routeId, bytes route, uint256 eta);
    event RouteAllowed(bytes32 indexed routeId, bytes route);
    event RouteRemoved(bytes32 indexed routeId, address by);
    event AssetConfigured(address indexed token, bool shieldEnabled, uint128 cap);
    event OutflowLimitSet(address indexed token, uint128 capacity, uint128 refillPerSec);
    event AssetChangeQueued(
        address indexed token,
        bool shieldEnabled,
        uint128 cap,
        uint128 capacity,
        uint128 refillPerSec,
        uint256 eta
    );
    event AssetChangeCancelled(address indexed token, address by);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);
    event GuardianSet(address indexed guardian);
    event PausedUntil(uint256 until, address by);
    event Unpaused(address by);
    event HatchScheduled(uint256 eta);
    event HatchCancelled();
    event HatchTriggered(uint256 root, uint256 leafCount, address by);
    event HatchPayout(address indexed token, address indexed to, uint256 amount);

    error NotOwner();
    error NotGuardian();
    error NotOwnerOrGuardian();
    error NotHatch();
    error NotCanaries();
    error BadWiring();
    error Reentrancy();
    error ShieldDisabled();
    error AssetNotListed();
    error ZeroAmount();
    error NotInField();
    error CapExceeded();
    error FeeOnTransferToken();
    error TransferFailed();
    error Expired();
    error UnknownRoot();
    error NullifierAlreadySpent();
    error ZeroRecipient();
    error ZeroRelayer();
    error InvalidProof();
    error RateLimited();
    error Paused();
    error HatchActive();
    error HatchNotTriggered();
    error HatchAlreadyScheduled();
    error HatchNotScheduled();
    error HatchNotReady();
    error HatchExpired();
    error BadPauseDuration();
    error PauseCooldown();
    error NotPaused();
    error NothingQueued();
    error TooEarly();
    error ChangeExpired();
    error SameToken();
    error RouteNotAllowed();
    error WrongEpoch();
    error TicketUsed();
    error AdapterMisbehaved();
    error InsufficientOutput();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier nonReentrant() {
        if (_locked != 1) revert Reentrancy();
        _locked = 2;
        _;
        _locked = 1;
    }

    /// @dev Deploy registry, canaries and hatch first, each bound to this pool's predicted address.
    ///      The three must be distinct, each must point back at this pool and report the role it is
    ///      wired into, so a mis-wired deployment (swapped, duplicated, foreign) reverts instead of
    ///      going live. Constructor-only code: costs no runtime size.
    constructor(VerifierRegistry registry_, address canaries_, address hatch_, address owner_) {
        if (
            canaries_ == hatch_ || canaries_ == address(registry_) || hatch_ == address(registry_)
                || registry_.pool() != address(this) || registry_.ROLE() != ROLE_VERIFIER_REGISTRY
                || IPoolBound(canaries_).pool() != address(this)
                || IPoolBound(canaries_).ROLE() != ROLE_CANARIES || IPoolBound(hatch_).pool() != address(this)
                || IPoolBound(hatch_).ROLE() != ROLE_HATCH
        ) revert BadWiring();
        registry = registry_;
        canaries = canaries_;
        hatch = hatch_;
        owner = owner_;
        emit OwnershipTransferred(address(0), owner_);
    }

    // ---------------------------------------------------------------- shield

    /// @notice Deposit `amount` of `token` as a new note. Only the note's private half
    ///         (`partialNote` = P2(T_PNOTE, npk, rho, policy_hash)) is published; the contract
    ///         completes cm = P2(T_CM, partialNote, token, amount) itself, so the amount is honest.
    ///         The cap bounds the ACCOUNTED balance, so tokens sent straight to the pool can neither
    ///         fill the cap (deposit DoS) nor count as note-backed funds.
    function shield(address token, uint128 amount, uint256 partialNote, bytes calldata encryptedNote)
        external
        nonReentrant
        returns (uint256 leafIndex)
    {
        _requireLive();
        AssetConfig memory cfg = assets[token];
        if (!cfg.shieldEnabled) revert ShieldDisabled();
        if (amount == 0) revert ZeroAmount();
        if (partialNote >= P) revert NotInField();

        uint256 accounted = uint256(cfg.accounted) + amount;
        if (accounted > cfg.cap || accounted > type(uint112).max) revert CapExceeded();
        uint256 before = IERC20Minimal(token).balanceOf(address(this));
        _safeTransferFrom(token, msg.sender, address(this), amount);
        if (IERC20Minimal(token).balanceOf(address(this)) - before != amount) revert FeeOnTransferToken();
        assets[token].accounted = uint112(accounted);

        uint256 cm = Poseidon2.hash4(T_CM, partialNote, uint256(uint160(token)), amount);
        leafIndex = _insertLeaf(cm);
        _updateRoot();
        emit Shielded(leafIndex, cm, token, amount, partialNote, encryptedNote);
    }

    // ---------------------------------------------------------------- joinsplit

    /// @notice Private transfer / split / merge / unshield. Anyone may submit (e.g. a relayer):
    ///         recipient, relayer, deadline and ciphertexts are bound into the proof via ext_hash.
    ///         The proof is checked by the registry's current JOINSPLIT verifier. `publicOut + fee`
    ///         is drawn from the asset's outflow bucket; `RateLimited` means "retry later".
    function transact(Transaction calldata t) external nonReentrant {
        _requireLive();
        if (block.timestamp > t.deadline) revert Expired();
        if (!isKnownRoot(t.root)) revert UnknownRoot();
        if (!assets[t.token].listed) revert AssetNotListed();
        if (t.publicOut != 0 && t.recipient == address(0)) revert ZeroRecipient();
        if (t.fee != 0 && t.relayer == address(0)) revert ZeroRelayer();
        for (uint256 i; i < 2; ++i) {
            if (t.nullifiers[i] >= P || t.commitments[i] >= P) revert NotInField();
            if (nullifierSpent[t.nullifiers[i]]) revert NullifierAlreadySpent();
        }
        uint256 outflow = uint256(t.publicOut) + t.fee;
        if (outflow != 0) _consumeOutflow(t.token, outflow); // before the costly verify: fail cheap

        if (!registry.verifier(JOINSPLIT).verify(t.proof, _publicInputs(t))) revert InvalidProof();

        nullifierSpent[t.nullifiers[0]] = true;
        nullifierSpent[t.nullifiers[1]] = true;
        uint256 first = _insertLeaf(t.commitments[0]);
        _insertLeaf(t.commitments[1]);
        _updateRoot();
        emit Transacted(first, t.nullifiers, t.commitments, t.encryptedOutputs);

        if (t.publicOut != 0) _safeTransfer(t.token, t.recipient, t.publicOut);
        if (t.fee != 0) _safeTransfer(t.token, t.relayer, t.fee);
        if (outflow != 0) emit Unshielded(t.token, t.recipient, t.publicOut, t.relayer, t.fee);
    }

    /// @notice keccak256(abi.encode(chainid, pool, recipient, relayer, deadline, ctHash)) mod p,
    ///         ctHash = keccak256(abi.encodePacked(keccak256(ct0), keccak256(ct1))). Mirrors the SDK.
    function extHash(address recipient, address relayer, uint64 deadline, bytes[2] calldata encryptedOutputs)
        public
        view
        returns (uint256)
    {
        bytes32 ctHash =
            keccak256(abi.encodePacked(keccak256(encryptedOutputs[0]), keccak256(encryptedOutputs[1])));
        return uint256(
            keccak256(abi.encode(block.chainid, address(this), recipient, relayer, deadline, ctHash))
        ) % P;
    }

    function _publicInputs(Transaction calldata t) private view returns (bytes32[] memory pi) {
        pi = new bytes32[](9);
        pi[0] = bytes32(t.root);
        pi[1] = bytes32(t.nullifiers[0]);
        pi[2] = bytes32(t.nullifiers[1]);
        pi[3] = bytes32(t.commitments[0]);
        pi[4] = bytes32(t.commitments[1]);
        pi[5] = bytes32(uint256(uint160(t.token)));
        pi[6] = bytes32(uint256(t.publicOut));
        pi[7] = bytes32(uint256(t.fee));
        pi[8] = bytes32(extHash(t.recipient, t.relayer, t.deadline, t.encryptedOutputs));
    }

    /// @notice The live JOINSPLIT verifier (v0 exposed it as an immutable; kept for tooling).
    function joinsplitVerifier() external view returns (IVerifier) {
        return registry.verifier(JOINSPLIT);
    }

    // ---------------------------------------------------------------- swap

    /// @notice Private swap (docs/SWAP.md). Anyone may submit; relayer and deadline are bound via
    ///         ext_hash, everything else is a public input of the proof. `amountIn + fee` leaves the
    ///         pool, so it is drawn from tokenIn's outflow bucket before the proof is checked; the
    ///         output re-enters like a deposit (tokenOut must be open for deposits, under its cap).
    function swap(SwapTx calldata s) external nonReentrant returns (uint256 amountOut) {
        bytes32 routeId = _checkSwap(s);
        _consumeOutflow(s.tokenIn, uint256(s.amountIn) + s.fee);
        if (!registry.verifier(SWAP).verify(s.proof, _swapPublicInputs(s, routeId))) revert InvalidProof();
        nullifierSpent[s.nullifiers[0]] = true;
        nullifierSpent[s.nullifiers[1]] = true;
        ticketUsed[s.ticket] = true;

        amountOut = _executeSwap(s);
        uint256 acc = uint256(assets[s.tokenOut].accounted) + amountOut;
        if (acc > assets[s.tokenOut].cap || acc > type(uint112).max) revert CapExceeded();
        assets[s.tokenOut].accounted = uint112(acc);

        _insertSwapOutputs(s, amountOut, routeId);
        if (s.fee != 0) _safeTransfer(s.tokenIn, s.relayer, s.fee);
    }

    function _insertSwapOutputs(SwapTx calldata s, uint256 amountOut, bytes32 routeId) private {
        uint256 outCm = Poseidon2.hash4(T_CM, s.outPartial, uint256(uint160(s.tokenOut)), amountOut);
        uint256 first = _insertLeaf(s.changeCommitment);
        _insertLeaf(outCm);
        _updateRoot();
        SwapRecord memory r;
        r.nullifiers = s.nullifiers;
        r.changeCommitment = s.changeCommitment;
        r.changeHint = s.changeHint;
        r.outCommitment = outCm;
        r.amountIn = s.amountIn;
        r.amountOut = amountOut;
        r.relayer = s.relayer;
        r.fee = s.fee;
        r.ticket = s.ticket;
        r.routeId = routeId;
        emit Swapped(first, s.tokenIn, s.tokenOut, r);
    }

    function _checkSwap(SwapTx calldata s) private view returns (bytes32 routeId) {
        _requireLive();
        if (block.timestamp > s.deadline) revert Expired();
        if (s.epoch != block.timestamp / EPOCH) revert WrongEpoch();
        if (!isKnownRoot(s.root)) revert UnknownRoot();
        if (s.tokenIn == s.tokenOut) revert SameToken();
        if (!assets[s.tokenIn].listed) revert AssetNotListed();
        if (!assets[s.tokenOut].shieldEnabled) revert ShieldDisabled();
        if (s.amountIn == 0) revert ZeroAmount();
        if (s.fee != 0 && s.relayer == address(0)) revert ZeroRelayer();
        routeId = keccak256(s.route);
        if (!routeAllowed[routeId]) revert RouteNotAllowed();
        if (s.changeCommitment >= P || s.changeHint >= P || s.outPartial >= P || s.ticket >= P) revert NotInField();
        for (uint256 i; i < 2; ++i) {
            if (s.nullifiers[i] >= P) revert NotInField();
            if (nullifierSpent[s.nullifiers[i]]) revert NullifierAlreadySpent();
        }
        if (ticketUsed[s.ticket]) revert TicketUsed();
    }

    /// @dev Send exactly amountIn to the adapter and measure both balances: the adapter must take
    ///      nothing more and return at least minAmountOut of tokenOut. Runs under the reentrancy lock.
    function _executeSwap(SwapTx calldata s) private returns (uint256 amountOut) {
        address adapter = address(registry.verifier(SWAP_ADAPTER));
        uint256 inBefore = IERC20Minimal(s.tokenIn).balanceOf(address(this));
        uint256 outBefore = IERC20Minimal(s.tokenOut).balanceOf(address(this));
        _safeTransfer(s.tokenIn, adapter, s.amountIn);
        ISwapAdapter(adapter).swap(s.tokenIn, s.tokenOut, s.amountIn, s.route);
        if (IERC20Minimal(s.tokenIn).balanceOf(address(this)) != inBefore - s.amountIn) revert AdapterMisbehaved();
        amountOut = IERC20Minimal(s.tokenOut).balanceOf(address(this)) - outBefore;
        if (amountOut == 0 || amountOut < s.minAmountOut) revert InsufficientOutput();
    }

    /// @notice keccak256(abi.encode(chainid, pool, relayer, deadline)) mod p. Mirrors the SDK.
    function swapExtHash(address relayer, uint64 deadline) public view returns (uint256) {
        return uint256(keccak256(abi.encode(block.chainid, address(this), relayer, deadline))) % P;
    }

    function _swapPublicInputs(SwapTx calldata s, bytes32 routeId) private view returns (bytes32[] memory pi) {
        pi = new bytes32[](15);
        pi[0] = bytes32(s.root);
        pi[1] = bytes32(s.nullifiers[0]);
        pi[2] = bytes32(s.nullifiers[1]);
        pi[3] = bytes32(s.changeCommitment);
        pi[4] = bytes32(s.changeHint);
        pi[5] = bytes32(s.outPartial);
        pi[6] = bytes32(uint256(uint160(s.tokenIn)));
        pi[7] = bytes32(uint256(uint160(s.tokenOut)));
        pi[8] = bytes32(uint256(s.amountIn));
        pi[9] = bytes32(uint256(s.minAmountOut));
        pi[10] = bytes32(uint256(s.fee));
        pi[11] = bytes32(uint256(routeId) % P);
        pi[12] = bytes32(uint256(s.epoch));
        pi[13] = bytes32(s.ticket);
        pi[14] = bytes32(swapExtHash(s.relayer, s.deadline));
    }

    // ---------------------------------------------------------------- admin: swap routes

    /// @notice Queue `route` for the allowlist; `applyRoute` installs it within
    ///         [eta, eta + GRACE_PERIOD], eta = now + LOOSEN_DELAY. Re-queueing restarts the delay.
    function queueRoute(bytes calldata route) external onlyOwner {
        bytes32 id = keccak256(route);
        uint256 eta = block.timestamp + LOOSEN_DELAY;
        routeEta[id] = uint64(eta);
        emit RouteQueued(id, route, eta);
    }

    function applyRoute(bytes calldata route) external onlyOwner {
        bytes32 id = keccak256(route);
        uint256 eta = routeEta[id];
        if (eta == 0) revert NothingQueued();
        if (block.timestamp < eta) revert TooEarly();
        if (block.timestamp > eta + GRACE_PERIOD) revert ChangeExpired();
        delete routeEta[id];
        routeAllowed[id] = true;
        emit RouteAllowed(id, route);
    }

    /// @notice Remove a route, or drop its queued addition. Owner or guardian (restrict-only).
    function removeRoute(bytes32 routeId) external {
        if (msg.sender != owner && msg.sender != guardian) revert NotOwnerOrGuardian();
        delete routeEta[routeId];
        routeAllowed[routeId] = false;
        emit RouteRemoved(routeId, msg.sender);
    }

    // ---------------------------------------------------------------- outflow rate limit

    /// @notice What `token` could send out right now (publicOut + fee), exit floor included.
    function availableOutflow(address token) public view returns (uint256 level) {
        OutflowLimit memory lim = outflowLimits[token];
        Bucket memory b = outflowBuckets[token];
        // Exit floor: whatever the owner configured, the note-backed balance can always drain with an
        // EXIT_FLOOR_PERIOD time constant. Based on min(accounted, actual): donations cannot raise it
        // (accounted ignores them) and issuer burns/freezes lower it (actual < accounted). base < 2^112,
        // so nothing below can overflow and capacity/rate fit in uint128.
        uint256 base = _min(assets[token].accounted, IERC20Minimal(token).balanceOf(address(this)));
        uint256 capacity = _max(lim.capacity, _ceilDiv(base, EXIT_FLOOR_PERIOD / EXIT_FLOOR_BURST));
        uint256 rate = _max(lim.refillPerSec, _ceilDiv(base, EXIT_FLOOR_PERIOD));
        level = b.level + (block.timestamp - b.updatedAt) * rate;
        if (level > capacity) level = capacity;
    }

    function _consumeOutflow(address token, uint256 amount) internal {
        uint256 level = availableOutflow(token);
        if (amount > level) revert RateLimited();
        outflowBuckets[token] = Bucket({level: uint128(level - amount), updatedAt: uint64(block.timestamp)});
        // Saturating: an outflow can exceed `accounted` only if it is not note-backed (forged proof
        // draining a donation); never underflow-revert.
        uint256 acc = assets[token].accounted;
        assets[token].accounted = uint112(acc > amount ? acc - amount : 0);
    }

    // ---------------------------------------------------------------- admin: assets (cannot touch funds)

    /// @notice List `token`, or change its limits.
    ///         - First listing applies at once (the asset has no notes yet); the bucket starts full.
    ///         - Afterwards every field that TIGHTENS (shield off, lower cap, capacity or refill)
    ///           applies at once; if any field LOOSENS, the full target is queued for LOOSEN_DELAY
    ///           and applied by `applyAssetChange` within [eta, eta + GRACE_PERIOD]. Each call
    ///           replaces the previous queue.
    ///         Never blocks withdrawals: `listed` is permanent and the exit floor caps how tight
    ///         the outflow bucket can get.
    function setAsset(address token, bool shieldEnabled, uint128 cap, uint128 capacity, uint128 refillPerSec)
        external
        onlyOwner
    {
        if (token == address(0)) revert AssetNotListed();
        AssetConfig memory cur = assets[token];
        if (!cur.listed) {
            _writeAsset(token, shieldEnabled, cap, capacity, refillPerSec);
            outflowBuckets[token] = Bucket({level: capacity, updatedAt: uint64(block.timestamp)});
            return;
        }
        OutflowLimit memory lim = outflowLimits[token];
        _writeAsset(
            token,
            shieldEnabled && cur.shieldEnabled,
            _min128(cap, cur.cap),
            _min128(capacity, lim.capacity),
            _min128(refillPerSec, lim.refillPerSec)
        );
        if (
            (shieldEnabled && !cur.shieldEnabled) || cap > cur.cap || capacity > lim.capacity
                || refillPerSec > lim.refillPerSec
        ) {
            uint256 eta = block.timestamp + LOOSEN_DELAY;
            pendingAssets[token] = PendingAsset({
                cap: cap,
                eta: uint64(eta),
                shieldEnabled: shieldEnabled,
                capacity: capacity,
                refillPerSec: refillPerSec
            });
            emit AssetChangeQueued(token, shieldEnabled, cap, capacity, refillPerSec, eta);
        } else if (pendingAssets[token].eta != 0) {
            delete pendingAssets[token];
            emit AssetChangeCancelled(token, msg.sender);
        }
    }

    /// @notice Apply a queued loosening once LOOSEN_DELAY has passed and before it expires.
    function applyAssetChange(address token) external onlyOwner {
        PendingAsset memory p = pendingAssets[token];
        if (p.eta == 0) revert NothingQueued();
        if (block.timestamp < p.eta) revert TooEarly();
        if (block.timestamp > p.eta + GRACE_PERIOD) revert ChangeExpired();
        delete pendingAssets[token];
        _writeAsset(token, p.shieldEnabled, p.cap, p.capacity, p.refillPerSec);
    }

    /// @notice Drop a queued loosening. Owner or guardian (restrict-only).
    function cancelAssetChange(address token) external {
        if (msg.sender != owner && msg.sender != guardian) revert NotOwnerOrGuardian();
        if (pendingAssets[token].eta == 0) revert NothingQueued();
        delete pendingAssets[token];
        emit AssetChangeCancelled(token, msg.sender);
    }

    function _writeAsset(
        address token,
        bool shieldEnabled,
        uint128 cap,
        uint128 capacity,
        uint128 refillPerSec
    ) private {
        AssetConfig storage a = assets[token]; // field-wise: keeps `accounted`
        a.listed = true;
        a.shieldEnabled = shieldEnabled;
        a.cap = cap;
        outflowLimits[token] = OutflowLimit({capacity: capacity, refillPerSec: refillPerSec});
        emit AssetConfigured(token, shieldEnabled, cap);
        emit OutflowLimitSet(token, capacity, refillPerSec);
    }

    // ---------------------------------------------------------------- guardian pause (restrict-only, bounded)

    function setGuardian(address guardian_) external onlyOwner {
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    /// @notice Pause shield + transact for `duration` (<= MAX_PAUSE). Guardian only. A new pause
    ///         needs PAUSE_COOLDOWN of unpaused time since the last one ended; the cooldown lives in
    ///         pool state, so swapping guardians does not reset it, and a pause cannot be extended.
    function pause(uint256 duration) external {
        if (msg.sender != guardian) revert NotGuardian();
        if (duration == 0 || duration > MAX_PAUSE) revert BadPauseDuration();
        uint256 last = pausedUntil; // 0 = never paused
        if (last != 0 && block.timestamp < last + PAUSE_COOLDOWN) revert PauseCooldown();
        uint256 until = block.timestamp + duration;
        pausedUntil = uint48(until);
        emit PausedUntil(until, msg.sender);
    }

    /// @notice End the current pause early (owner or guardian). The cooldown runs from now.
    function unpause() external {
        if (msg.sender != owner && msg.sender != guardian) revert NotOwnerOrGuardian();
        if (block.timestamp >= pausedUntil) revert NotPaused();
        pausedUntil = uint48(block.timestamp);
        emit Unpaused(msg.sender);
    }

    function isPaused() public view returns (bool) {
        return block.timestamp < pausedUntil;
    }

    // ---------------------------------------------------------------- hatch (irreversible)

    /// @notice Arm the governance hatch: executable within [eta, eta + GRACE_PERIOD], eta = now +
    ///         HATCH_DELAY. Once that window lapses the schedule is dead and must be made again,
    ///         which restarts the full delay, so a stale schedule can never fire without notice.
    function scheduleHatch() external onlyOwner {
        if (hatchTriggeredAt != 0) revert HatchActive();
        if (hatchEta != 0 && block.timestamp <= uint256(hatchEta) + GRACE_PERIOD) revert HatchAlreadyScheduled();
        uint256 eta = block.timestamp + HATCH_DELAY;
        hatchEta = uint48(eta);
        emit HatchScheduled(eta);
    }

    function cancelHatch() external onlyOwner {
        if (hatchTriggeredAt != 0) revert HatchActive();
        if (hatchEta == 0) revert HatchNotScheduled();
        hatchEta = 0;
        emit HatchCancelled();
    }

    function executeHatch() external onlyOwner {
        if (hatchTriggeredAt != 0) revert HatchActive();
        if (hatchEta == 0) revert HatchNotScheduled();
        if (block.timestamp < hatchEta) revert HatchNotReady();
        if (block.timestamp > uint256(hatchEta) + GRACE_PERIOD) revert HatchExpired();
        _triggerHatch();
    }

    /// @notice A proven canary break triggers the hatch immediately. Idempotent, so a bounty still
    ///         pays out if the hatch already triggered.
    function triggerHatchFromCanary() external {
        if (msg.sender != canaries) revert NotCanaries();
        if (hatchTriggeredAt == 0) _triggerHatch();
    }

    /// @notice The Hatch contract pays verified claims. Nothing else can ever move funds out
    ///         after the trigger (transact is dead), and this cannot run before it.
    function hatchPayout(address token, address to, uint256 amount) external nonReentrant {
        if (msg.sender != hatch) revert NotHatch();
        if (hatchTriggeredAt == 0) revert HatchNotTriggered();
        _safeTransfer(token, to, amount);
        emit HatchPayout(token, to, amount);
    }

    function _triggerHatch() private {
        uint256 root = currentRoot;
        hatchTriggeredAt = uint48(block.timestamp);
        hatchRoot = root;
        emit HatchTriggered(root, nextLeafIndex, msg.sender);
    }

    function _requireLive() internal view {
        if (hatchTriggeredAt != 0) revert HatchActive();
        if (block.timestamp < pausedUntil) revert Paused();
    }

    // ---------------------------------------------------------------- ownership

    function transferOwnership(address to) external onlyOwner {
        pendingOwner = to;
        emit OwnershipTransferStarted(msg.sender, to);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    // ---------------------------------------------------------------- helpers

    function _max(uint256 a, uint256 b) private pure returns (uint256) {
        return a > b ? a : b;
    }

    function _min(uint256 a, uint256 b) internal pure returns (uint256) {
        return a < b ? a : b;
    }

    function _ceilDiv(uint256 a, uint256 b) private pure returns (uint256) {
        return a == 0 ? 0 : (a - 1) / b + 1;
    }

    function _min128(uint128 a, uint128 b) private pure returns (uint128) {
        return a < b ? a : b;
    }

    function _safeTransfer(address token, address to, uint256 amount) internal {
        _callOptionalReturn(token, abi.encodeCall(IERC20Minimal.transfer, (to, amount)));
    }

    function _safeTransferFrom(address token, address from, address to, uint256 amount) private {
        _callOptionalReturn(token, abi.encodeCall(IERC20Minimal.transferFrom, (from, to, amount)));
    }

    function _callOptionalReturn(address token, bytes memory data) private {
        if (token.code.length == 0) revert TransferFailed();
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
