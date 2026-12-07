// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {Canaries} from "../src/emergency/Canaries.sol";
import {IPoolEmergency} from "../src/interfaces/IPoolEmergency.sol";
import {CanariesHarness} from "./harness/CanariesHarness.sol";
import {V1Fixture} from "./helpers/V1Fixture.sol";

contract RefusesEth {
    receive() external payable {
        revert("no");
    }

    function pull(Canaries c, address payable to) external {
        c.withdrawOwed(to);
    }
}

/// Shor Bounty canaries. The success paths need secrets nobody has for the real constants, so they
/// run against CanariesHarness: the SAME checks with a fake SRS ([TAU]_2 computed off-chain by
/// `python3 script/canary_points.py g2 <TAU>`) and a fake canary address (vm.addr(K)).
contract CanariesTest is V1Fixture {
    uint256 constant BN_R = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001;
    uint256 constant SECP_P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F;
    uint256 constant SECP_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
    uint256 constant SECP_GX = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798;

    // Fake SRS: tau and [tau]_2 (EIP-197 order) from script/canary_points.py.
    uint256 constant TAU = 0x2a1b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f809;
    uint256 constant TAU_G2_X_IM = 0x27d9afe282aaf4dd9d29c5b7e1b882879b00ed1aa4f9f2f045943e59aa4e9cf3;
    uint256 constant TAU_G2_X_RE = 0x173dc3c60d8f4f6dcef1d030d99171db8a29d1ec9f36b8f16157a7fd5bdcaab5;
    uint256 constant TAU_G2_Y_IM = 0x2ba5076a7a73a6141c4fe8d45d28f6df3054fde2f585a06c9c80c76f27ac1b50;
    uint256 constant TAU_G2_Y_RE = 0x11bcfd24afb2677a725a4a89731eddd3a47a8b239126ca05a6eeeb314248215c;
    // Fake secp256k1 canary key.
    uint256 constant K = 0xc0ffee5eed0fca4a7e7a11c0ffee5eed0fca4a7e7a11c0ffee5eed0fca4a7e7a;

    CanariesHarness harness;
    Canaries prod;
    address payable claimant = payable(makeAddr("claimant"));
    address payable copier = payable(makeAddr("copier"));
    bytes32 constant SALT = keccak256("salt");

    function setUp() public {
        vm.warp(1_700_000_000);
        address poolAddr = address(0xB001);
        harness = new CanariesHarness(
            IPoolEmergency(poolAddr), [TAU_G2_X_IM, TAU_G2_X_RE, TAU_G2_Y_IM, TAU_G2_Y_RE], vm.addr(K)
        );
        _deployMockSystem(poolAddr, harness);
        _shieldNote(1, 1, 100e18);
        prod = new Canaries(IPoolEmergency(poolAddr));
        _fund(5 ether);
    }

    function _fund(uint256 amount) internal {
        address funder = makeAddr("funder");
        vm.deal(funder, amount);
        vm.prank(funder);
        (bool ok,) = address(harness).call{value: amount}("");
        assertTrue(ok);
    }

    function _commit(uint256 secret, address who, bytes32 salt) internal {
        vm.prank(who);
        harness.commit(keccak256(abi.encode(secret, who, salt)));
    }

    // ================================================================== BN254 check

    function test_bn254_acceptsTrapdoorOfFakeSrs() public view {
        assertTrue(harness.isSrsTrapdoor(TAU));
    }

    function test_bn254_rejectsWrongTau() public view {
        assertFalse(harness.isSrsTrapdoor(0));
        assertFalse(harness.isSrsTrapdoor(1));
        assertFalse(harness.isSrsTrapdoor(TAU + 1));
        assertFalse(harness.isSrsTrapdoor(TAU - 1));
        assertFalse(harness.isSrsTrapdoor(BN_R - TAU)); // -tau
        assertFalse(harness.isSrsTrapdoor(TAU + BN_R)); // same scalar, non-canonical
        assertFalse(harness.isSrsTrapdoor(BN_R));
        assertFalse(harness.isSrsTrapdoor(type(uint256).max));
    }

    function test_fuzz_bn254_rejectsOthers(uint256 tau) public view {
        vm.assume(tau != TAU);
        assertFalse(harness.isSrsTrapdoor(tau));
    }

    function test_fuzz_bn254_productionRejects(uint256 tau) public view {
        assertFalse(prod.isSrsTrapdoor(tau));
    }

    /// Canaries' [x]_2 and G2 must be the very words the generated verifier pairs against.
    function test_bn254_srsMatchesGeneratedVerifier() public view {
        string memory src = vm.readFile("src/verifiers/generated/JoinsplitVerifier.sol");
        _assertWordsInOrder(
            src, "// Fixed G2 point", [prod.G2_X_IM(), prod.G2_X_RE(), prod.G2_Y_IM(), prod.G2_Y_RE()]
        );
        _assertWordsInOrder(
            src, "// G2 point from VK", [prod.SRS_X_IM(), prod.SRS_X_RE(), prod.SRS_Y_IM(), prod.SRS_Y_RE()]
        );
    }

    function _assertWordsInOrder(string memory src, string memory marker, uint256[4] memory words)
        internal
        pure
    {
        uint256 pos = vm.indexOf(src, marker);
        assertTrue(pos != type(uint256).max, marker);
        for (uint256 i; i < 4; ++i) {
            uint256 at = vm.indexOf(src, vm.toString(bytes32(words[i])));
            assertTrue(at != type(uint256).max && at > pos, "word missing or out of order");
            pos = at;
        }
    }

    // ================================================================== secp256k1 check

    /// The ecrecover trick computes k*G: same address as vm.addr(k) for every k.
    function test_fuzz_secp_ecrecoverTrickIsKTimesG(uint256 k) public pure {
        k = bound(k, 1, SECP_N - 1);
        address viaTrick = ecrecover(bytes32(0), 27, bytes32(SECP_GX), bytes32(mulmod(k, SECP_GX, SECP_N)));
        assertEq(viaTrick, vm.addr(k));
    }

    function test_secp_acceptsCanaryKeyAndRejectsOthers() public view {
        assertTrue(harness.isCanaryKey(K));
        assertFalse(harness.isCanaryKey(0));
        assertFalse(harness.isCanaryKey(K + 1));
        assertFalse(harness.isCanaryKey(SECP_N - K)); // -k: same x, odd/even y flipped
        assertFalse(harness.isCanaryKey(SECP_N));
        assertFalse(harness.isCanaryKey(type(uint256).max));
    }

    function test_fuzz_secp_productionRejects(uint256 k) public view {
        assertFalse(prod.isCanaryKey(k));
    }

    /// Recompute P on-chain: first counter c with keccak256(TAG || uint256(c)) mod p on the curve,
    /// even y. Must reproduce the constants (and script/canary_points.py).
    function test_secp_canaryPointDerivation() public view {
        bytes memory tag = bytes(prod.CANARY_TAG());
        assertEq(string(tag), "Shorproof secp256k1 canary v1");
        uint256 x;
        uint256 y;
        uint256 c;
        for (;; ++c) {
            x = uint256(keccak256(abi.encodePacked(tag, c))) % SECP_P;
            uint256 rhs = addmod(mulmod(mulmod(x, x, SECP_P), x, SECP_P), 7, SECP_P);
            y = _modexp(rhs, (SECP_P + 1) / 4, SECP_P);
            if (mulmod(y, y, SECP_P) == rhs) break;
        }
        if (y & 1 == 1) y = SECP_P - y;
        assertEq(c, 0);
        assertEq(x, prod.CANARY_X());
        assertEq(y, prod.CANARY_Y());
        assertEq(address(uint160(uint256(keccak256(abi.encodePacked(x, y))))), prod.CANARY_ADDR());
    }

    function _modexp(uint256 b, uint256 e, uint256 m) internal view returns (uint256) {
        (bool ok, bytes memory out) = address(0x05).staticcall(abi.encode(32, 32, 32, b, e, m));
        require(ok);
        return abi.decode(out, (uint256));
    }

    // ================================================================== claims

    function test_bn254Claim_paysPotAndTriggersHatch() public {
        uint256 root = pool.currentRoot();
        _commit(TAU, claimant, SALT);
        vm.warp(block.timestamp + harness.REVEAL_DELAY());
        harness.claimBn254(TAU, claimant, SALT);

        assertEq(claimant.balance, 5 ether);
        assertEq(address(harness).balance, 0);
        assertTrue(harness.bn254Broken());
        assertEq(pool.hatchTriggeredAt(), block.timestamp);
        assertEq(pool.hatchRoot(), root);

        vm.expectRevert(Canaries.AlreadyClaimed.selector);
        harness.claimBn254(TAU, claimant, SALT);
    }

    function test_secpClaim_paysPotAndTriggersHatch() public {
        _commit(K, claimant, SALT);
        vm.warp(block.timestamp + 1 hours);
        harness.claimSecp256k1(K, claimant, SALT);
        assertEq(claimant.balance, 5 ether);
        assertTrue(harness.secp256k1Broken());
        assertGt(pool.hatchTriggeredAt(), 0);
    }

    function test_claim_rejectsInvalidSecretEvenWithCommit() public {
        _commit(TAU + 1, claimant, SALT);
        _commit(K + 1, claimant, SALT);
        vm.warp(block.timestamp + 1 hours);
        vm.expectRevert(Canaries.InvalidSecret.selector);
        harness.claimBn254(TAU + 1, claimant, SALT);
        vm.expectRevert(Canaries.InvalidSecret.selector);
        harness.claimSecp256k1(K + 1, claimant, SALT);
        assertEq(pool.hatchTriggeredAt(), 0);
        assertEq(address(harness).balance, 5 ether);
    }

    function test_claim_needsCommitAndDelay() public {
        vm.expectRevert(Canaries.NoCommit.selector);
        harness.claimBn254(TAU, claimant, SALT);
        _commit(TAU, claimant, SALT);
        vm.warp(block.timestamp + 1 hours - 1);
        vm.expectRevert(Canaries.RevealTooEarly.selector);
        harness.claimBn254(TAU, claimant, SALT);
        vm.expectRevert(Canaries.NoCommit.selector); // the commitment binds the salt
        harness.claimBn254(TAU, claimant, bytes32(0));
    }

    /// A mempool copier sees (secret, claimant, salt) in the pending reveal.
    function test_commitReveal_blocksFrontRunner() public {
        _commit(TAU, claimant, SALT);
        vm.warp(block.timestamp + 1 hours);

        // 1. Redirecting the payout needs an aged commitment the copier cannot have.
        vm.prank(copier);
        vm.expectRevert(Canaries.NoCommit.selector);
        harness.claimBn254(TAU, copier, SALT);
        // 2. Committing now is too late to front-run (1 hour), and the honest reveal lands first.
        vm.prank(copier);
        harness.commit(keccak256(abi.encode(TAU, copier, SALT)));
        vm.prank(copier);
        vm.expectRevert(Canaries.RevealTooEarly.selector);
        harness.claimBn254(TAU, copier, SALT);
        // 3. Replaying the honest calldata verbatim just pays the honest claimant.
        vm.prank(copier);
        harness.claimBn254(TAU, claimant, SALT);
        assertEq(claimant.balance, 5 ether);
        assertEq(copier.balance, 0);
        vm.warp(block.timestamp + 1 hours);
        vm.expectRevert(Canaries.AlreadyClaimed.selector);
        harness.claimBn254(TAU, copier, SALT);
    }

    function test_commitReveal_earlierCommitCanRevealFirst() public {
        _commit(K, claimant, SALT);
        vm.warp(block.timestamp + 10 minutes);
        _commit(K, copier, SALT);
        vm.warp(block.timestamp + 50 minutes);
        vm.expectRevert(Canaries.RevealTooEarly.selector);
        harness.claimSecp256k1(K, copier, SALT);
        harness.claimSecp256k1(K, claimant, SALT);
        assertEq(claimant.balance, 5 ether);
    }

    function test_commit_keepsEarliestTime() public {
        bytes32 c = keccak256(abi.encode(TAU, claimant, SALT));
        harness.commit(c);
        uint256 t0 = block.timestamp;
        vm.warp(t0 + 1 days);
        harness.commit(c);
        assertEq(harness.commitTime(c), t0);
    }

    function test_bothCanaries_independentPots_hatchOnce() public {
        _commit(TAU, claimant, SALT);
        _commit(K, copier, SALT);
        vm.warp(block.timestamp + 1 hours);
        harness.claimBn254(TAU, claimant, SALT);
        uint256 t0 = pool.hatchTriggeredAt();
        _fund(2 ether);
        vm.warp(block.timestamp + 1 days);
        harness.claimSecp256k1(K, copier, SALT); // still pays; hatch trigger is idempotent
        assertEq(claimant.balance, 5 ether);
        assertEq(copier.balance, 2 ether);
        assertEq(pool.hatchTriggeredAt(), t0);

        address funder = makeAddr("late");
        vm.deal(funder, 1 ether);
        vm.prank(funder);
        (bool ok,) = address(harness).call{value: 1 ether}("");
        assertFalse(ok, "both dead: funding refused");
    }

    function test_refusingClaimant_payoutDeferredThenPulled() public {
        RefusesEth r = new RefusesEth();
        harness.commit(keccak256(abi.encode(TAU, address(r), SALT)));
        vm.warp(block.timestamp + 1 hours);
        harness.claimBn254(TAU, payable(address(r)), SALT);
        assertTrue(harness.bn254Broken());
        assertGt(pool.hatchTriggeredAt(), 0);
        assertEq(harness.owed(address(r)), 5 ether);

        _fund(1 ether); // later funding is not mixed with the deferred payout
        _commit(K, claimant, SALT);
        vm.warp(block.timestamp + 1 hours);
        harness.claimSecp256k1(K, claimant, SALT);
        assertEq(claimant.balance, 1 ether);

        address payable dest = payable(makeAddr("dest"));
        r.pull(harness, dest);
        assertEq(dest.balance, 5 ether);
        assertEq(harness.totalOwed(), 0);
    }
}
