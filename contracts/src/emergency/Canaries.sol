// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {IPoolEmergency, ROLE_CANARIES} from "../interfaces/IPoolEmergency.sol";

/// @title Shor Bounty: two cryptographic canaries guarding the pool
/// @notice An ETH pot (anyone can fund it via `receive`) paid in full to whoever proves either break:
///         - BN254: the KZG trapdoor tau of the SRS the generated JoinsplitVerifier pairs against.
///           Knowing tau lets anyone forge proofs, so the pool's soundness is gone.
///         - secp256k1: the private key k of a nothing-up-my-sleeve point P (try-and-increment
///           hash-to-curve of "Shorproof secp256k1 canary v1"; see script/canary_points.py).
///           Nobody knows log_G(P), so a claim means discrete logs on secp256k1 are breakable,
///           and with them the owner/guardian keys and every depositor's EOA.
///         A valid claim pays the pot and triggers the pool's hatch at once (no delay).
///
///         Claims are commit-reveal: `commit(keccak256(abi.encode(secret, claimant, salt)))`, then
///         reveal at least REVEAL_DELAY later. The commitment binds the payout address, so copying a
///         revealed secret out of the mempool gains nothing: the copier has no aged commitment.
/// @dev    UNAUDITED. Testnet only. Guarantees: only a secret that passes the on-chain check pays or
///         triggers; each canary pays once. Does NOT guarantee that a break is ever reported (a
///         quantum attacker may prefer to stay quiet), nor that two independent discoverers are paid
///         in commit order: the first valid reveal whose own commitment has aged wins.
contract Canaries {
    uint256 public constant REVEAL_DELAY = 1 hours;
    bytes32 public constant ROLE = ROLE_CANARIES;
    uint8 public constant BN254 = 1;
    uint8 public constant SECP256K1 = 2;

    // ------------------------------------------------------------------ BN254
    uint256 internal constant BN_Q = 0x30644e72e131a029b85045b68181585d97816a916871ca8d3c208c16d87cfd47;
    uint256 internal constant BN_R = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001;
    // G2 generator, EIP-197 word order (x.imag, x.real, y.imag, y.real): the verifier's "Fixed G2 point".
    uint256 public constant G2_X_IM = 0x198e9393920d483a7260bfb731fb5d25f1aa493335a9e71297e485b7aef312c2;
    uint256 public constant G2_X_RE = 0x1800deef121f1e76426a00665e5c4479674322d4f75edadd46debd5cd992f6ed;
    uint256 public constant G2_Y_IM = 0x090689d0585ff075ec9e99ad690c3395bc4b313370b38ef355acdadcd122975b;
    uint256 public constant G2_Y_RE = 0x12c85ea5db8c6deb4aab71808dcb408fe3d1e7690c43d37b4ce6cc0166fa7daa;
    // [tau]_2 of the SRS: the verifier's "G2 point from VK" (src/verifiers/generated/JoinsplitVerifier.sol,
    // function `pairing`). test/Canaries.t.sol checks these words against the generated file.
    uint256 public constant SRS_X_IM = 0x260e01b251f6f1c7e7ff4e580791dee8ea51d87a358e038b4efe30fac09383c1;
    uint256 public constant SRS_X_RE = 0x0118c4d5b837bcc2bc89b5b398b5974e9f5944073b32078b7e231fec938883b0;
    uint256 public constant SRS_Y_IM = 0x04fc6369f7110fe3d25156c1bb9a72859cf2a04641f99ba4ee413c80da6a5fe4;
    uint256 public constant SRS_Y_RE = 0x22febda3c0c0632a56475b4214e5615e11e6dd3f96e6cea2854a87d4dacc5e55;

    // ------------------------------------------------------------------ secp256k1
    uint256 internal constant SECP_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
    uint256 internal constant SECP_GX = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798;
    string public constant CANARY_TAG = "Shorproof secp256k1 canary v1";
    /// @notice P = first counter c >= 0 with x = keccak256(TAG || uint256(c)) mod p on the curve
    ///         (c = 0 here), y = the even square root of x^3 + 7.
    uint256 public constant CANARY_X = 0x5fa50a2d5225133c04642f806f0ff3f16121961f8a68aee2569f42b70f090844;
    uint256 public constant CANARY_Y = 0x36bf49484fd10845f5e9b62a03ebc41a1f62bdbd535881d83ac0d64d99030048;
    /// @notice address(keccak256(CANARY_X || CANARY_Y)): the Ethereum address of P.
    address public constant CANARY_ADDR = 0x8A8E4eEe0E2BCf97B1419ede4694A7bAF9d089e2;

    IPoolEmergency public immutable pool;
    mapping(bytes32 commitment => uint256) public commitTime; // earliest time seen
    bool public bn254Broken;
    bool public secp256k1Broken;
    /// @notice Payouts a claimant's address refused (pull them with `withdrawOwed`).
    mapping(address => uint256) public owed;
    uint256 public totalOwed;
    uint256 private _locked = 1;

    event Funded(address indexed from, uint256 amount);
    event Committed(bytes32 indexed commitment, uint256 time);
    event CanaryClaimed(uint8 indexed kind, address indexed claimant, uint256 secret, uint256 pot);
    event PayoutDeferred(address indexed claimant, uint256 amount);
    event OwedWithdrawn(address indexed claimant, uint256 amount);

    error Reentrancy();
    error AllCanariesDead();
    error AlreadyClaimed();
    error NoCommit();
    error RevealTooEarly();
    error InvalidSecret();
    error NothingOwed();
    error TransferFailed();

    modifier nonReentrant() {
        if (_locked != 1) revert Reentrancy();
        _locked = 2;
        _;
        _locked = 1;
    }

    constructor(IPoolEmergency pool_) {
        pool = pool_;
    }

    /// @notice Fund the bounty. Refused once both canaries have paid (the ETH would be stranded).
    receive() external payable {
        if (bn254Broken && secp256k1Broken) revert AllCanariesDead();
        emit Funded(msg.sender, msg.value);
    }

    /// @notice Step 1: record `keccak256(abi.encode(secret, claimant, salt))`. Re-committing the same
    ///         hash keeps the earliest time.
    function commit(bytes32 commitment) external {
        if (commitTime[commitment] == 0) {
            commitTime[commitment] = block.timestamp;
            emit Committed(commitment, block.timestamp);
        }
    }

    /// @notice Step 2 (BN254): reveal the SRS trapdoor tau. Pays the pot to `claimant` and triggers
    ///         the hatch. Anyone may submit; the payout always goes to the committed `claimant`.
    function claimBn254(uint256 tau, address payable claimant, bytes32 salt) external nonReentrant {
        if (bn254Broken) revert AlreadyClaimed();
        _checkCommit(tau, claimant, salt);
        if (!isSrsTrapdoor(tau)) revert InvalidSecret();
        bn254Broken = true;
        _payAndTrigger(BN254, tau, claimant);
    }

    /// @notice Step 2 (secp256k1): reveal k with k*G = P. Pays the pot and triggers the hatch.
    function claimSecp256k1(uint256 k, address payable claimant, bytes32 salt) external nonReentrant {
        if (secp256k1Broken) revert AlreadyClaimed();
        _checkCommit(k, claimant, salt);
        if (!isCanaryKey(k)) revert InvalidSecret();
        secp256k1Broken = true;
        _payAndTrigger(SECP256K1, k, claimant);
    }

    /// @notice Pull a payout that was deferred because the claimant address refused ETH; the
    ///         claimant picks where it goes.
    function withdrawOwed(address payable to) external nonReentrant {
        uint256 amount = owed[msg.sender];
        if (amount == 0) revert NothingOwed();
        owed[msg.sender] = 0;
        totalOwed -= amount;
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
        emit OwedWithdrawn(msg.sender, amount);
    }

    /// @notice True iff 0 < tau < r and e(tau*G1, G2) == e(G1, [tau]_2), i.e. the pairing product
    ///         e(tau*G1, G2) * e(-G1, [tau]_2) == 1 (precompiles 0x07 and 0x08).
    function isSrsTrapdoor(uint256 tau) public view returns (bool) {
        if (tau == 0 || tau >= BN_R) return false;
        (bool ok, bytes memory out) = address(0x07).staticcall(abi.encode(uint256(1), uint256(2), tau));
        if (!ok || out.length != 64) return false;
        (uint256 x, uint256 y) = abi.decode(out, (uint256, uint256));
        uint256[4] memory t2 = _srsTauG2();
        (ok, out) = address(0x08)
            .staticcall(
                abi.encode(
                    x, y, G2_X_IM, G2_X_RE, G2_Y_IM, G2_Y_RE, uint256(1), BN_Q - 2, t2[0], t2[1], t2[2], t2[3]
                )
            );
        return ok && out.length == 32 && abi.decode(out, (uint256)) == 1;
    }

    /// @notice True iff 0 < k < n and k*G = P. ecrecover(0, 27, Gx, k*Gx mod n) returns the address
    ///         of Gx^-1 * (s*R - 0*G) with R = G (Gy is even, so v = 27), i.e. of k*G.
    function isCanaryKey(uint256 k) public view returns (bool) {
        if (k == 0 || k >= SECP_N) return false;
        return
            ecrecover(bytes32(0), 27, bytes32(SECP_GX), bytes32(mulmod(k, SECP_GX, SECP_N))) == _canaryAddr();
    }

    function _checkCommit(uint256 secret, address claimant, bytes32 salt) private view {
        uint256 t = commitTime[keccak256(abi.encode(secret, claimant, salt))];
        if (t == 0) revert NoCommit();
        if (block.timestamp < t + REVEAL_DELAY) revert RevealTooEarly();
    }

    function _payAndTrigger(uint8 kind, uint256 secret, address payable claimant) private {
        pool.triggerHatchFromCanary();
        uint256 pot = address(this).balance - totalOwed;
        emit CanaryClaimed(kind, claimant, secret, pot);
        if (pot == 0) return;
        (bool ok,) = claimant.call{value: pot}("");
        if (!ok) {
            owed[claimant] += pot;
            totalOwed += pot;
            emit PayoutDeferred(claimant, pot);
        }
    }

    /// @dev [tau]_2 of the production SRS. Virtual only so tests can plug in a fake SRS whose tau
    ///      they know; production code never overrides it.
    function _srsTauG2() internal view virtual returns (uint256[4] memory) {
        return [SRS_X_IM, SRS_X_RE, SRS_Y_IM, SRS_Y_RE];
    }

    /// @dev Address of the secp256k1 canary point. Virtual only for tests (see above).
    function _canaryAddr() internal view virtual returns (address) {
        return CANARY_ADDR;
    }
}
