// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {Poseidon2} from "../hash/Poseidon2.sol";
import {IPoolEmergency, ROLE_HATCH} from "../interfaces/IPoolEmergency.sol";
import {IERC20Minimal} from "../interfaces/IERC20Minimal.sol";

/// @title Post-hatch exit: pure-Poseidon2 note claims, no proofs
/// @notice After the pool's hatch triggers (time t0), the tree is frozen at `pool.hatchRoot()`:
///         1. Commit window [t0, t0 + 30d): commit keccak256(abi.encode(sk, nf, recipient, salt)).
///            The earliest timestamp per commitment is kept. Commit for EVERY note before the window
///            closes and before revealing any: notes without a commitment can never be claimed.
///         2. Reveal window [t0 + 30d, t0 + 60d): reveal the note opening. The contract derives
///            auth, nk, npk, partial, cm exactly like circuits/lib, checks the Merkle path to
///            hatchRoot, derives nf, requires the pool never spent it, and requires a commitment
///            for (sk, nf, recipient, salt) made in the commit window. One claim per nf; a reveal
///            backed by an EARLIER commitment replaces the current one.
///
///         The spending key is inside the commitment preimage. A nullifier alone is NOT secret (it
///         leaks through reverted transacts, relayers, eth_call to public RPCs), so a commitment over
///         (nf, recipient, salt) would let anyone who saw nf commit first and later replay the owner's
///         revealed opening to their own recipient. With sk inside, only someone who knew sk before
///         the reveal window opened can hold a valid commitment, and commits close before any reveal
///         (so before any sk is public). "Earliest commitment wins" therefore means "whoever knew the
///         key first wins", not "whoever revealed first". (sk, not nk: a viewing key may contain nk.)
///         3. From t0 + 60d: per asset, the pool's balance is snapshotted once, and each claim is paid
///            value * min(1, snapshot / totalClaimed) (rounded down) through `pool.hatchPayout`.
///
///         Why the reveal is `sk` and not (auth, nk): with npk = P2(T_NPK, auth), the note commits to
///         auth only. Nothing on-chain could tie a revealed nk to it, so an owner could pick any nk',
///         get a fresh "unspent" nullifier P2(T_NF, nk', cm, pos), and re-claim notes already spent
///         (and claim one note many times). Deriving nk = P2(T_NK, sk) and auth = P2(T_AUTH, sk) from
///         the same sk is the binding the joinsplit circuit itself relies on. Revealing sk is NOT
///         free: nk links every note this key ever spent in this pool. Wallets derive sk per
///         (chain, pool) (packages/sdk/src/account.ts), so a claim here exposes no key used in any
///         other pool.
///         Pool v1 on testnet predates that and uses one key per chain. Keep the X-Wing seed and any
///         viewing key independent of sk. See docs/EMERGENCY.md, "What a hatch claim reveals".
/// @dev    UNAUDITED. Testnet only. Time-based windows (Arbitrum's ~24h forced-inclusion delay is far
///         below 30 days). Guarantees: no payout before the reveal window closes; per asset, total
///         payouts never exceed the snapshotted pool balance; each nf is paid at most once.
///         Does NOT guarantee full repayment: notes forged before the trigger (e.g. with a broken
///         BN254 verifier) sit under hatchRoot like real ones, are indistinguishable here, and dilute
///         everyone pro rata. Notes not claimed in time are not paid.
contract Hatch {
    uint256 public constant COMMIT_WINDOW = 30 days;
    uint256 public constant REVEAL_WINDOW = 30 days;
    uint256 public constant TREE_DEPTH = 32;
    bytes32 public constant ROLE = ROLE_HATCH;

    uint256 internal constant P = Poseidon2.P;
    uint256 internal constant T_AUTH = 0x53500001;
    uint256 internal constant T_NK = 0x53500002;
    uint256 internal constant T_NPK = 0x53500003;
    uint256 internal constant T_CM = 0x53500004;
    uint256 internal constant T_NF = 0x53500005;
    uint256 internal constant T_NODE = 0x53500006;
    uint256 internal constant T_PNOTE = 0x53500007;
    uint256 internal constant T_POLICY = 0x53500008;

    /// @notice Everything needed to recompute a note's leaf and nullifier. For an agent note
    ///         (policyHash != 0) the claim also needs the OWNER's key and the policy's params hash:
    ///         policyHash = P2(T_POLICY, npk(ownerSk), paramsHash). The owner's key, not the agent's,
    ///         is then the claim key in the commitment, so an agent can't claim its sub-account's
    ///         notes to itself (docs/SWAP.md). Owner notes leave both fields 0.
    struct NoteOpening {
        uint256 sk;
        uint256 ownerSk;
        uint256 paramsHash;
        address asset;
        uint128 value;
        uint256 rho;
        uint256 policyHash;
        uint32 position;
        uint256[32] path; // siblings, leaf level first (circuits/lib/src/merkle.nr order)
    }

    struct Claim {
        address recipient;
        uint48 commitTime;
        bool paid;
        address asset;
        uint128 value;
    }

    IPoolEmergency public immutable pool;
    mapping(bytes32 commitment => uint256) public commitTime;
    mapping(uint256 nf => Claim) public claims;
    mapping(address asset => uint256) public totalClaimed;
    mapping(address asset => uint256) public balanceSnapshot;
    mapping(address asset => bool) public finalized;
    uint256 private _locked = 1;

    event Committed(bytes32 indexed commitment, uint256 time);
    event Claimed(
        uint256 indexed nf,
        address indexed recipient,
        address indexed asset,
        uint256 value,
        uint256 commitTime
    );
    event ClaimReplaced(
        uint256 indexed nf, address previousRecipient, address indexed recipient, uint256 commitTime
    );
    event Finalized(address indexed asset, uint256 balance, uint256 totalClaimed);
    event Paid(uint256 indexed nf, address indexed recipient, address indexed asset, uint256 amount);

    error Reentrancy();
    error HatchNotTriggered();
    error CommitWindowClosed();
    error NotRevealWindow();
    error RevealWindowOpen();
    error ZeroRecipient();
    error ZeroValue();
    error NotInField();
    error AssetNotListed();
    error NotInHatchTree();
    error NullifierSpent();
    error NoCommit();
    error NotEarlier();
    error NoClaim();
    error AlreadyPaid();
    error AlreadyFinalized();
    error NotPolicyOwner();

    modifier nonReentrant() {
        if (_locked != 1) revert Reentrancy();
        _locked = 2;
        _;
        _locked = 1;
    }

    constructor(IPoolEmergency pool_) {
        pool = pool_;
    }

    // ---------------------------------------------------------------- 1. commit

    /// @notice Record keccak256(abi.encode(claimKey, nf, recipient, salt)) during the commit window,
    ///         claimKey = sk for owner notes and the owner's sk for agent notes. Use a
    ///         fresh random salt per commitment (the hash is public and sk-dependent).
    function commit(bytes32 commitment) external {
        uint256 t0 = _triggeredAt();
        if (block.timestamp >= t0 + COMMIT_WINDOW) revert CommitWindowClosed();
        if (commitTime[commitment] == 0) {
            commitTime[commitment] = block.timestamp;
            emit Committed(commitment, block.timestamp);
        }
    }

    // ---------------------------------------------------------------- 2. reveal

    /// @notice Claim the note `n` for `recipient`. Anyone may submit; `n.sk`, `recipient` and `salt`
    ///         must match a commitment made in the commit window. Publishes sk (see docs/EMERGENCY.md,
    ///         "What a hatch claim reveals").
    function reveal(NoteOpening calldata n, address recipient, bytes32 salt) external returns (uint256 nf) {
        uint256 revealStart = _revealStart();
        if (recipient == address(0)) revert ZeroRecipient();
        (bool listed,,,) = pool.assets(n.asset);
        if (!listed) revert AssetNotListed();

        nf = nullifierOf(n);
        if (pool.nullifierSpent(nf)) revert NullifierSpent();
        _claim(nf, n.policyHash == 0 ? n.sk : n.ownerSk, n.asset, n.value, recipient, salt, revealStart);
    }

    /// @dev Record (or improve) the claim `id` for `value` of `asset`, backed by the commitment
    ///      keccak256(abi.encode(claimKey, id, recipient, salt)) made in the commit window.
    function _claim(
        uint256 id,
        uint256 claimKey,
        address asset,
        uint256 value,
        address recipient,
        bytes32 salt,
        uint256 revealStart
    ) internal {
        uint256 ct = commitTime[keccak256(abi.encode(claimKey, id, recipient, salt))];
        if (ct == 0 || ct >= revealStart) revert NoCommit(); // (commit() already enforces < revealStart)

        Claim storage c = claims[id];
        if (c.commitTime == 0) {
            claims[id] = Claim({
                recipient: recipient, commitTime: uint48(ct), paid: false, asset: asset, value: uint128(value)
            });
            totalClaimed[asset] += value;
            emit Claimed(id, recipient, asset, value, ct);
        } else if (ct < c.commitTime) {
            // Same id => same opening => same asset and value (barring a Poseidon2 collision).
            emit ClaimReplaced(id, c.recipient, recipient, ct);
            c.recipient = recipient;
            c.commitTime = uint48(ct);
        } else {
            revert NotEarlier();
        }
    }

    function _revealStart() internal view returns (uint256 revealStart) {
        revealStart = _triggeredAt() + COMMIT_WINDOW;
        if (block.timestamp < revealStart || block.timestamp >= revealStart + REVEAL_WINDOW) {
            revert NotRevealWindow();
        }
    }

    /// @dev For an agent note or order, the claim needs the owner's key: policyHash must be
    ///      P2(T_POLICY, npk(ownerSk), paramsHash).
    function _checkPolicyOwner(uint256 policyHash, uint256 ownerSk, uint256 paramsHash) internal pure {
        if (policyHash == 0) return;
        if (ownerSk >= P || paramsHash >= P) revert NotInField();
        uint256 ownerNpk = Poseidon2.hash2(T_NPK, Poseidon2.hash2(T_AUTH, ownerSk));
        if (Poseidon2.hash3(T_POLICY, ownerNpk, paramsHash) != policyHash) revert NotPolicyOwner();
    }

    /// @notice Recompute the note's nullifier from its opening, checking that its leaf is under
    ///         hatchRoot. Matches circuits/lib: auth = P2(T_AUTH, sk), nk = P2(T_NK, sk),
    ///         npk = P2(T_NPK, auth), partial = P2(T_PNOTE, npk, rho, policy_hash),
    ///         cm = P2(T_CM, partial, asset, value), node = P2(T_NODE, l, r), nf = P2(T_NF, nk, cm, pos).
    ///         All field inputs must be canonical (< p).
    function nullifierOf(NoteOpening calldata n) public view returns (uint256 nf) {
        if (n.sk >= P || n.rho >= P || n.policyHash >= P) revert NotInField();
        if (n.value == 0) revert ZeroValue();
        _checkPolicyOwner(n.policyHash, n.ownerSk, n.paramsHash);
        uint256 npk = Poseidon2.hash2(T_NPK, Poseidon2.hash2(T_AUTH, n.sk));
        uint256 partialNote = Poseidon2.hash4(T_PNOTE, npk, n.rho, n.policyHash);
        uint256 cm = Poseidon2.hash4(T_CM, partialNote, uint256(uint160(n.asset)), n.value);

        uint256 node = cm;
        uint256 idx = n.position;
        for (uint256 h; h < TREE_DEPTH; ++h) {
            uint256 sibling = n.path[h];
            if (sibling >= P) revert NotInField();
            node = idx & 1 == 0
                ? Poseidon2.hash3(T_NODE, node, sibling)
                : Poseidon2.hash3(T_NODE, sibling, node);
            idx >>= 1;
        }
        uint256 root = pool.hatchRoot();
        if (root == 0 || node != root) revert NotInHatchTree();
        nf = Poseidon2.hash4(T_NF, Poseidon2.hash2(T_NK, n.sk), cm, n.position);
    }

    // ---------------------------------------------------------------- 3. payout

    /// @notice Snapshot `asset`'s pool balance (once). Called lazily by the first `withdraw`.
    function finalize(address asset) external {
        _requirePayoutPhase();
        if (finalized[asset]) revert AlreadyFinalized();
        _finalize(asset);
    }

    /// @notice Pay claim `nf` to its recipient (anyone may call).
    function withdraw(uint256 nf) external nonReentrant returns (uint256 amount) {
        _requirePayoutPhase();
        Claim storage c = claims[nf];
        if (c.commitTime == 0) revert NoClaim();
        if (c.paid) revert AlreadyPaid();
        c.paid = true;
        address asset = c.asset;
        if (!finalized[asset]) _finalize(asset);
        amount = _share(c.value, balanceSnapshot[asset], totalClaimed[asset]);
        if (amount != 0) pool.hatchPayout(asset, c.recipient, amount);
        emit Paid(nf, c.recipient, asset, amount);
    }

    /// @notice What `nf` would be paid (live balance until the asset is finalized).
    function payoutOf(uint256 nf) external view returns (uint256) {
        Claim memory c = claims[nf];
        if (c.commitTime == 0 || c.paid) return 0;
        uint256 bal =
            finalized[c.asset] ? balanceSnapshot[c.asset] : IERC20Minimal(c.asset).balanceOf(address(pool));
        return _share(c.value, bal, totalClaimed[c.asset]);
    }

    /// @dev value * min(1, bal / total), rounded down, so the shares of one asset sum to <= bal.
    ///      bal < total in the pro-rata branch; clamping bal to 2^128 - 1 keeps value * bal < 2^256
    ///      and can only lower a payout (only reachable with absurd balances).
    function _share(uint256 value, uint256 bal, uint256 total) private pure returns (uint256) {
        if (bal >= total) return value;
        if (bal > type(uint128).max) bal = type(uint128).max;
        return value * bal / total;
    }

    function _finalize(address asset) private {
        uint256 bal = IERC20Minimal(asset).balanceOf(address(pool));
        balanceSnapshot[asset] = bal;
        finalized[asset] = true;
        emit Finalized(asset, bal, totalClaimed[asset]);
    }

    function _requirePayoutPhase() private view {
        if (block.timestamp < _triggeredAt() + COMMIT_WINDOW + REVEAL_WINDOW) revert RevealWindowOpen();
    }

    function _triggeredAt() internal view returns (uint256 t0) {
        t0 = pool.hatchTriggeredAt();
        if (t0 == 0) revert HatchNotTriggered();
    }
}
