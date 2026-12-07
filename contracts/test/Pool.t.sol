// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {console2} from "forge-std/Test.sol";
import {Pool} from "../src/Pool.sol";
import {Canaries} from "../src/emergency/Canaries.sol";
import {MockVerifier} from "./mocks/MockVerifier.sol";
import {V1Fixture} from "./helpers/V1Fixture.sol";

/// End-to-end with a REAL proof: the scenario (test/fixtures/joinsplit/scenario.json) was built by
/// packages/sdk/scripts/make-joinsplit-fixture.ts and proven by circuits/scripts/build-verifier.sh.
/// v1: the verifier is read from the VerifierRegistry; the emergency layer is wired in.
contract PoolTest is V1Fixture {
    function setUp() public {
        _deployRealFixture(Canaries(payable(address(0))));
    }

    /// Same as v0 (no tree mirroring), so the logged shield gas is comparable.
    function _shield() internal returns (uint256 leaf) {
        vm.prank(alice);
        leaf = pool.shield(
            address(token),
            uint128(vm.parseJsonUint(sc, ".shieldAmount")),
            vm.parseJsonUint(sc, ".partialNote"),
            hex"5e1f"
        );
    }

    function _tx() internal view returns (Pool.Transaction memory t) {
        t = _fixtureTx();
    }

    // ------------------------------------------------------------------ happy path

    function test_shieldComputesCommitmentAndRootOnChain() public {
        uint256 g = gasleft();
        uint256 leaf = _shield();
        console2.log("shield gas:", g - gasleft());
        assertEq(leaf, 0);
        assertEq(pool.currentRoot(), vm.parseJsonUint(sc, ".rootAfterShield"), "on-chain root == SDK root");
        assertEq(token.balanceOf(address(pool)), 100e18);
    }

    function test_extHashMatchesSdk() public view {
        Pool.Transaction memory t = _tx();
        assertEq(
            pool.extHash(t.recipient, t.relayer, t.deadline, t.encryptedOutputs),
            vm.parseJsonUint(sc, ".extHash")
        );
    }

    function test_realProof_transferAndUnshield() public {
        _shield();
        Pool.Transaction memory t = _tx();
        vm.prank(t.relayer); // anyone can submit; the relayer is bound by ext_hash regardless
        uint256 g = gasleft();
        pool.transact(t);
        console2.log("transact gas (verify + 2 nullifiers + 2 leaves + root):", g - gasleft());

        assertEq(token.balanceOf(t.recipient), 7e18, "unshielded to recipient");
        assertEq(token.balanceOf(t.relayer), 3e18, "relayer fee");
        assertEq(token.balanceOf(address(pool)), 90e18, "60 + 30 stay shielded");
        assertTrue(pool.nullifierSpent(t.nullifiers[0]));
        assertTrue(pool.nullifierSpent(t.nullifiers[1]));
        assertEq(pool.nextLeafIndex(), 3);
    }

    // ------------------------------------------------------------------ attacks

    function test_replayRejected() public {
        _shield();
        Pool.Transaction memory t = _tx();
        pool.transact(t);
        vm.expectRevert(Pool.NullifierAlreadySpent.selector);
        pool.transact(t);
    }

    function test_redirectedRecipientRejected() public {
        _shield();
        Pool.Transaction memory t = _tx();
        t.recipient = makeAddr("thief");
        vm.expectRevert(); // ext_hash differs -> proof fails inside the verifier
        pool.transact(t);
    }

    function test_redirectedFeeRejected() public {
        _shield();
        Pool.Transaction memory t = _tx();
        t.relayer = makeAddr("frontrunner");
        vm.expectRevert();
        pool.transact(t);
    }

    function test_swappedCiphertextRejected() public {
        _shield();
        Pool.Transaction memory t = _tx();
        t.encryptedOutputs[0] = hex"deadbeef";
        vm.expectRevert();
        pool.transact(t);
    }

    function test_inflatedUnshieldRejected() public {
        _shield();
        Pool.Transaction memory t = _tx();
        t.publicOut += 1;
        vm.expectRevert();
        pool.transact(t);
    }

    function test_unknownRootRejected() public {
        _shield();
        Pool.Transaction memory t = _tx();
        t.root = 12345;
        vm.expectRevert(Pool.UnknownRoot.selector);
        pool.transact(t);
    }

    function test_proofBeforeShieldRejected() public {
        // The root only exists once the shield has happened on-chain.
        vm.expectRevert(Pool.UnknownRoot.selector);
        pool.transact(_tx());
    }

    function test_nonCanonicalNullifierRejected() public {
        _shield();
        Pool.Transaction memory t = _tx();
        t.nullifiers[0] += P; // same field element, different uint: must not be a fresh nullifier
        vm.expectRevert(Pool.NotInField.selector);
        pool.transact(t);
    }

    function test_expiredRejected() public {
        _shield();
        Pool.Transaction memory t = _tx();
        t.deadline = uint64(block.timestamp - 1);
        vm.expectRevert(Pool.Expired.selector);
        pool.transact(t);
    }

    function test_unlistedAssetRejected() public {
        _shield();
        Pool.Transaction memory t = _tx();
        t.token = address(0xdead);
        vm.expectRevert(Pool.AssetNotListed.selector);
        pool.transact(t);
    }

    // ------------------------------------------------------------------ shield rules

    function test_capEnforced() public {
        pool.setAsset(address(token), true, 50e18, CAPACITY, REFILL); // tightening: immediate
        vm.expectRevert(Pool.CapExceeded.selector);
        _shield();
    }

    function test_shieldDisabled() public {
        pool.setAsset(address(token), false, 1_000e18, CAPACITY, REFILL);
        vm.expectRevert(Pool.ShieldDisabled.selector);
        _shield();
    }

    function test_feeOnTransferTokenRejected() public {
        token.setFeeBps(10);
        vm.expectRevert(Pool.FeeOnTransferToken.selector);
        _shield();
    }

    function test_nonCanonicalPartialRejected() public {
        vm.prank(alice);
        vm.expectRevert(Pool.NotInField.selector);
        pool.shield(address(token), 1e18, P, "");
    }

    function test_delistingNeverTrapsFunds() public {
        _shield();
        pool.setAsset(address(token), false, 0, CAPACITY, REFILL); // owner stops deposits...
        pool.transact(_tx()); // ...but withdrawals still work
        assertEq(token.balanceOf(vm.parseJsonAddress(sc, ".recipient")), 7e18);
    }

    function test_onlyOwnerConfiguresAssets() public {
        vm.prank(alice);
        vm.expectRevert(Pool.NotOwner.selector);
        pool.setAsset(address(token), true, type(uint128).max, CAPACITY, REFILL);
    }

    function test_twoStepOwnership() public {
        pool.transferOwnership(alice);
        assertEq(pool.owner(), address(this));
        vm.prank(alice);
        pool.acceptOwnership();
        assertEq(pool.owner(), alice);
        assertEq(registry.pool(), address(pool));
        // the registry follows the pool's owner
        MockVerifier v = new MockVerifier(false);
        vm.prank(alice);
        registry.propose(JOINSPLIT, address(v));
    }

    // ------------------------------------------------------------------ v1: emergency layer on the real proof

    function test_v1_wiring() public view {
        assertEq(address(pool.registry()), address(registry));
        assertEq(pool.canaries(), address(canaries));
        assertEq(pool.hatch(), address(hatch));
        assertEq(address(pool.joinsplitVerifier()), registry.verifierOf(JOINSPLIT));
        assertEq(pool.guardian(), guardian);
    }

    function test_v1_realProof_rateLimitedThenLoosened() public {
        _shield();
        // Tighten the bucket below the 10e18 outflow (7 out + 3 fee): applies at once.
        pool.setAsset(address(token), true, CAP, 9e18, 0);
        vm.expectRevert(Pool.RateLimited.selector);
        pool.transact(_tx());
        // Loosening back is queued for 2 days; even then the proof still waits.
        pool.setAsset(address(token), true, CAP, 10e18, 0);
        vm.warp(block.timestamp + pool.LOOSEN_DELAY() - 1);
        vm.expectRevert(Pool.TooEarly.selector);
        pool.applyAssetChange(address(token));
        vm.warp(block.timestamp + 1);
        pool.applyAssetChange(address(token));
        pool.transact(_tx());
        assertEq(token.balanceOf(vm.parseJsonAddress(sc, ".recipient")), 7e18);
    }

    function test_v1_realProof_pauseBlocksThenExpires() public {
        _shield();
        uint256 max = pool.MAX_PAUSE();
        Pool.Transaction memory t = _tx();
        vm.prank(guardian);
        pool.pause(max);
        vm.expectRevert(Pool.Paused.selector);
        pool.transact(t);
        vm.warp(block.timestamp + max); // expires by itself
        pool.transact(t);
    }

    function test_v1_realProof_hatchBlocksTransact() public {
        _shield();
        _triggerHatchByGovernance();
        vm.expectRevert(Pool.HatchActive.selector);
        pool.transact(_tx());
    }

    function test_v1_realProof_verifierSwapNeedsTimelock() public {
        _shield();
        MockVerifier rejectAll = new MockVerifier(false);
        registry.propose(JOINSPLIT, address(rejectAll));
        vm.warp(block.timestamp + registry.MIN_DELAY());
        registry.execute(JOINSPLIT);
        // Pool reads the registry on every transact: the swapped-in verifier now decides.
        vm.expectRevert(Pool.InvalidProof.selector);
        pool.transact(_tx());
    }
}
