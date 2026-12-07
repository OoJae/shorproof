// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

/// @title PQAuthorizer: an owner whose every action needs a hash-based signature
/// @notice Holds admin roles (e.g. `Pool.owner`, which the VerifierRegistry reads live) and performs
///         a call only when it carries a one-time signature from a key in its Merkle tree.
///         Signatures are WOTS (w = 16) over keccak256, with every hash domain-separated by
///         (public seed, key index, chain, step), XMSS-style. Their security rests on keccak256 alone,
///         not on elliptic curves, so a quantum computer that breaks secp256k1 can't act as the owner.
/// @dev    UNAUDITED. Testnet only. Spec: docs/PQAUTH.md. Off-chain signer: packages/pqauth.
///
///         One-time keys: key `index` may sign ONE message, ever. Signing two different messages
///         with one key leaks enough of it to forge a third. The contract accepts any index at or
///         above `nextIndex` and then moves `nextIndex` past it, so:
///         - an index, once used on-chain, can never be used again;
///         - a signature that was revealed but never landed (e.g. its call reverted) dies as soon
///           as a later index executes. The signer never reuses an index, even after a failure.
///         A call that reverts reverts the whole execution, so nobody can burn an owner's
///         signature by submitting it with too little gas; they can only carry it out.
contract PQAuthorizer {
    /// @notice keccak256("shorproof/pqauth/v1"): the message domain.
    bytes32 public constant DOMAIN = keccak256("shorproof/pqauth/v1");
    uint256 public constant LEN = 67; // 64 message digits + 3 checksum digits, base 16
    uint256 public constant MAX_HEIGHT = 20;

    bytes32 public root;
    bytes32 public pubSeed;
    uint8 public height;
    /// @notice The lowest key index still usable in the current tree.
    uint64 public nextIndex;

    event Executed(uint64 indexed index, address indexed target, uint256 value, bytes data);
    event KeysRotated(bytes32 indexed root, bytes32 pubSeed, uint8 height);

    error Expired();
    error IndexUsed();
    error Exhausted();
    error BadPathLength();
    error BadSignature();
    error CallFailed(bytes returnData);
    error OnlySelf();
    error BadHeight();

    constructor(bytes32 root_, bytes32 pubSeed_, uint8 height_) {
        _setKeys(root_, pubSeed_, height_);
    }

    receive() external payable {}

    /// @notice Perform `target.call{value}(data)` if `sig` is key `index`'s signature of
    ///         `messageDigest(target, value, data, index, deadline)` and `path` proves the key is in
    ///         the tree. Anyone may submit it (e.g. a relayer); only the signer can produce it.
    function execute(
        address target,
        uint256 value,
        bytes calldata data,
        uint64 index,
        uint64 deadline,
        bytes32[LEN] calldata sig,
        bytes32[] calldata path
    ) external returns (bytes memory ret) {
        if (block.timestamp > deadline) revert Expired();
        if (index < nextIndex) revert IndexUsed();
        if (index >> height != 0) revert Exhausted();
        if (path.length != height) revert BadPathLength();
        bytes32 leaf = wotsLeaf(messageDigest(target, value, data, index, deadline), index, sig);
        if (rootFrom(leaf, index, path) != root) revert BadSignature();

        nextIndex = index + 1; // before the call: a re-entering signature must use a later index
        emit Executed(index, target, value, data);
        bool ok;
        (ok, ret) = target.call{value: value}(data);
        if (!ok) revert CallFailed(ret);
    }

    /// @notice Replace the key tree (when it runs low, or to retire a seed). Only through `execute`,
    ///         i.e. signed by a key of the current tree. The new tree starts at index 0.
    function rotateKeys(bytes32 root_, bytes32 pubSeed_, uint8 height_) external {
        if (msg.sender != address(this)) revert OnlySelf();
        _setKeys(root_, pubSeed_, height_);
        nextIndex = 0;
    }

    /// @notice What key `index` signs. Binds this chain, this contract, the current tree, the key
    ///         index and a deadline, so a signature can't be replayed elsewhere, later, or after a rotation.
    function messageDigest(address target, uint256 value, bytes calldata data, uint64 index, uint64 deadline)
        public
        view
        returns (bytes32)
    {
        return keccak256(
            abi.encode(
                DOMAIN, block.chainid, address(this), root, index, deadline, target, value, keccak256(data)
            )
        );
    }

    /// @notice The leaf a valid signature of `digest` by key `index` implies: each signature value is
    ///         hashed up its chain to the top (step 15), and the 67 tops are compressed into one leaf.
    function wotsLeaf(bytes32 digest, uint64 index, bytes32[LEN] calldata sig) public view returns (bytes32) {
        bytes32 seed = pubSeed;
        bytes32[LEN] memory tops;
        uint256 checksum;
        for (uint256 j; j < 64; ++j) {
            uint256 d = (uint256(digest) >> (252 - 4 * j)) & 15;
            checksum += 15 - d;
            tops[j] = _chain(seed, index, j, d, sig[j]);
        }
        // checksum <= 64 * 15 = 960 < 16^3: three digits, most significant first.
        for (uint256 k; k < 3; ++k) {
            uint256 d = (checksum >> (8 - 4 * k)) & 15;
            tops[64 + k] = _chain(seed, index, 64 + k, d, sig[64 + k]);
        }
        return keccak256(abi.encodePacked(bytes1(0x02), seed, uint32(index), tops));
    }

    /// @notice Merkle root implied by `leaf` at `index` and its sibling path (leaf level first).
    function rootFrom(bytes32 leaf, uint64 index, bytes32[] calldata path)
        public
        view
        returns (bytes32 node)
    {
        bytes32 seed = pubSeed;
        node = leaf;
        uint256 k = index;
        for (uint256 l; l < path.length; ++l) {
            (bytes32 left, bytes32 right) = k & 1 == 0 ? (node, path[l]) : (path[l], node);
            k >>= 1;
            node = keccak256(abi.encodePacked(bytes1(0x03), seed, uint8(l + 1), uint32(k), left, right));
        }
    }

    /// @dev x_{s+1} = keccak256(0x01 ‖ seed ‖ u32 index ‖ u8 chain ‖ u8 s ‖ x_s), from step `from` to 15.
    ///      Hashes in scratch memory past the free pointer, so the ~1,000 hashes of a verify don't grow memory.
    function _chain(bytes32 seed, uint256 index, uint256 chain, uint256 from, bytes32 x)
        private
        pure
        returns (bytes32 out)
    {
        assembly ("memory-safe") {
            let p := mload(0x40)
            mstore8(p, 0x01)
            mstore(add(p, 1), seed)
            mstore(add(p, 33), shl(224, index))
            mstore8(add(p, 37), chain)
            out := x
            for { let s := from } lt(s, 15) { s := add(s, 1) } {
                mstore8(add(p, 38), s)
                mstore(add(p, 39), out)
                out := keccak256(p, 71)
            }
        }
    }

    function _setKeys(bytes32 root_, bytes32 pubSeed_, uint8 height_) private {
        if (height_ == 0 || height_ > MAX_HEIGHT) revert BadHeight();
        root = root_;
        pubSeed = pubSeed_;
        height = height_;
        emit KeysRotated(root_, pubSeed_, height_);
    }
}
