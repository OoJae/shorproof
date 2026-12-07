// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {Poseidon2} from "./hash/Poseidon2.sol";
import {PoseidonMerkleTree} from "./tree/PoseidonMerkleTree.sol";
import {IVerifier} from "./interfaces/IVerifier.sol";
import {IERC20Minimal} from "./interfaces/IERC20Minimal.sol";

/// @title Shorproof shielded pool (v0: shield + joinsplit; swaps and the emergency layer come later)
/// @notice Notes are hash commitments in a Poseidon2 tree. Spending needs a ZK proof of knowledge of
///         a hash preimage (no ECDSA inside the pool). Amounts are RAW token units (`balanceOf`), which
///         stock splits never change; apps multiply by `uiMultiplier` only for display.
/// @dev    UNAUDITED. Testnet only. The owner can list assets and set caps; it can never move funds,
///         and delisting an asset only stops new deposits, never withdrawals.
contract Pool is PoseidonMerkleTree {
    uint256 internal constant P = Poseidon2.P;
    uint256 internal constant T_CM = 0x53500004;

    struct AssetConfig {
        bool listed; // ever listed: notes of this asset can always be spent/withdrawn
        bool shieldEnabled; // new deposits allowed
        uint128 cap; // max pool balance (raw units) after a deposit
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

    IVerifier public immutable joinsplitVerifier;
    address public owner;
    address public pendingOwner;
    mapping(address token => AssetConfig) public assets;
    mapping(uint256 nullifier => bool) public nullifierSpent;
    uint256 private _locked = 1;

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
    event Unshielded(address indexed token, address indexed recipient, uint256 amount, address relayer, uint256 fee);
    event AssetConfigured(address indexed token, bool shieldEnabled, uint128 cap);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    error NotOwner();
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

    constructor(IVerifier joinsplitVerifier_, address owner_) {
        joinsplitVerifier = joinsplitVerifier_;
        owner = owner_;
        emit OwnershipTransferred(address(0), owner_);
    }

    // ---------------------------------------------------------------- shield

    /// @notice Deposit `amount` of `token` as a new note. Only the note's private half
    ///         (`partialNote` = P2(T_PNOTE, npk, rho, policy_hash)) is published; the contract
    ///         completes cm = P2(T_CM, partialNote, token, amount) itself, so the amount is honest.
    function shield(address token, uint128 amount, uint256 partialNote, bytes calldata encryptedNote)
        external
        nonReentrant
        returns (uint256 leafIndex)
    {
        AssetConfig memory cfg = assets[token];
        if (!cfg.shieldEnabled) revert ShieldDisabled();
        if (amount == 0) revert ZeroAmount();
        if (partialNote >= P) revert NotInField();

        uint256 before = IERC20Minimal(token).balanceOf(address(this));
        if (before + amount > cfg.cap) revert CapExceeded();
        _safeTransferFrom(token, msg.sender, address(this), amount);
        if (IERC20Minimal(token).balanceOf(address(this)) - before != amount) revert FeeOnTransferToken();

        uint256 cm = Poseidon2.hash4(T_CM, partialNote, uint256(uint160(token)), amount);
        leafIndex = _insertLeaf(cm);
        _updateRoot();
        emit Shielded(leafIndex, cm, token, amount, partialNote, encryptedNote);
    }

    // ---------------------------------------------------------------- joinsplit

    /// @notice Private transfer / split / merge / unshield. Anyone may submit (e.g. a relayer):
    ///         recipient, relayer, deadline and ciphertexts are bound into the proof via ext_hash.
    function transact(Transaction calldata t) external nonReentrant {
        if (block.timestamp > t.deadline) revert Expired();
        if (!isKnownRoot(t.root)) revert UnknownRoot();
        if (!assets[t.token].listed) revert AssetNotListed();
        if (t.publicOut != 0 && t.recipient == address(0)) revert ZeroRecipient();
        if (t.fee != 0 && t.relayer == address(0)) revert ZeroRelayer();
        for (uint256 i; i < 2; ++i) {
            if (t.nullifiers[i] >= P || t.commitments[i] >= P) revert NotInField();
            if (nullifierSpent[t.nullifiers[i]]) revert NullifierAlreadySpent();
        }

        if (!joinsplitVerifier.verify(t.proof, _publicInputs(t))) revert InvalidProof();

        nullifierSpent[t.nullifiers[0]] = true;
        nullifierSpent[t.nullifiers[1]] = true;
        uint256 first = _insertLeaf(t.commitments[0]);
        _insertLeaf(t.commitments[1]);
        _updateRoot();
        emit Transacted(first, t.nullifiers, t.commitments, t.encryptedOutputs);

        if (t.publicOut != 0) _safeTransfer(t.token, t.recipient, t.publicOut);
        if (t.fee != 0) _safeTransfer(t.token, t.relayer, t.fee);
        if (t.publicOut != 0 || t.fee != 0) emit Unshielded(t.token, t.recipient, t.publicOut, t.relayer, t.fee);
    }

    /// @notice keccak256(abi.encode(chainid, pool, recipient, relayer, deadline, ctHash)) mod p,
    ///         ctHash = keccak256(abi.encodePacked(keccak256(ct0), keccak256(ct1))). Mirrors the SDK.
    function extHash(address recipient, address relayer, uint64 deadline, bytes[2] calldata encryptedOutputs)
        public
        view
        returns (uint256)
    {
        bytes32 ctHash = keccak256(abi.encodePacked(keccak256(encryptedOutputs[0]), keccak256(encryptedOutputs[1])));
        return uint256(keccak256(abi.encode(block.chainid, address(this), recipient, relayer, deadline, ctHash))) % P;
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

    // ---------------------------------------------------------------- admin (cannot touch funds)

    function setAsset(address token, bool shieldEnabled, uint128 cap) external onlyOwner {
        if (token == address(0)) revert AssetNotListed();
        assets[token] = AssetConfig({listed: true, shieldEnabled: shieldEnabled, cap: cap});
        emit AssetConfigured(token, shieldEnabled, cap);
    }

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

    // ---------------------------------------------------------------- token helpers

    function _safeTransfer(address token, address to, uint256 amount) private {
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
