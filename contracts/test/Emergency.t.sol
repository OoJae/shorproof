// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {Pool} from "../src/Pool.sol";
import {Canaries} from "../src/emergency/Canaries.sol";
import {VerifierRegistry} from "../src/verifiers/VerifierRegistry.sol";
import {MockVerifier} from "./mocks/MockVerifier.sol";
import {V1Fixture} from "./helpers/V1Fixture.sol";

/// Pause, guardian powers, governance hatch and outflow rate limits, on a mock-verifier pool
/// (any proof passes, so transacts are cheap to drive).
contract EmergencyTest is V1Fixture {
    address bob = makeAddr("bob");

    function setUp() public {
        vm.warp(1_700_000_000);
        _deployMockSystem(address(0xB001), Canaries(payable(address(0))));
        _shieldNote(1, 1, 500e18);
    }

    function _withdraw(uint256 seed, uint128 amount) internal {
        _forgeTx(seed, 0, 0, amount, bob);
    }

    // ================================================================== guardian pause

    function test_pause_onlyGuardian() public {
        vm.expectRevert(Pool.NotGuardian.selector);
        pool.pause(1 days); // not even the owner
        vm.prank(alice);
        vm.expectRevert(Pool.NotGuardian.selector);
        pool.pause(1 days);
    }

    function test_pause_blocksShieldAndTransact() public {
        vm.prank(guardian);
        pool.pause(1 days);
        assertTrue(pool.isPaused());
        vm.prank(alice);
        vm.expectRevert(Pool.Paused.selector);
        pool.shield(address(token), 1e18, 1, "");
        Pool.Transaction memory t = _mockTx(1, 0, 0, 1e18, bob);
        vm.expectRevert(Pool.Paused.selector);
        pool.transact(t);
    }

    function test_pause_expiresOnItsOwn() public {
        uint256 max = pool.MAX_PAUSE();
        vm.prank(guardian);
        pool.pause(max);
        vm.warp(block.timestamp + max - 1);
        assertTrue(pool.isPaused());
        vm.warp(block.timestamp + 1);
        assertFalse(pool.isPaused());
        _withdraw(1, 1e18); // nobody had to unpause
        _shieldNote(2, 2, 1e18);
    }

    function test_pause_durationBounded() public {
        vm.startPrank(guardian);
        uint256 max = pool.MAX_PAUSE();
        vm.expectRevert(Pool.BadPauseDuration.selector);
        pool.pause(max + 1);
        vm.expectRevert(Pool.BadPauseDuration.selector);
        pool.pause(0);
        pool.pause(max);
        vm.stopPrank();
        assertEq(pool.pausedUntil(), block.timestamp + max);
    }

    function test_pause_cannotBeExtended() public {
        vm.startPrank(guardian);
        pool.pause(1 days);
        vm.warp(block.timestamp + 12 hours);
        vm.expectRevert(Pool.PauseCooldown.selector);
        pool.pause(7 days);
        vm.stopPrank();
    }

    function test_pause_cooldownEnforced() public {
        vm.prank(guardian);
        pool.pause(1 days);
        uint256 end = block.timestamp + 1 days;
        vm.warp(end + pool.PAUSE_COOLDOWN() - 1);
        vm.prank(guardian);
        vm.expectRevert(Pool.PauseCooldown.selector);
        pool.pause(1 days);
        vm.warp(end + pool.PAUSE_COOLDOWN());
        vm.prank(guardian);
        pool.pause(1 days);
    }

    function test_pause_cooldownSurvivesGuardianSwap() public {
        vm.prank(guardian);
        pool.pause(1 days);
        vm.warp(block.timestamp + 1 days);
        address g2 = makeAddr("guardian2");
        pool.setGuardian(g2);
        vm.prank(g2);
        vm.expectRevert(Pool.PauseCooldown.selector);
        pool.pause(1 days);
    }

    function test_unpause_earlyByOwnerOrGuardian_cooldownFromThen() public {
        vm.prank(guardian);
        pool.pause(7 days);
        vm.warp(block.timestamp + 1 days);
        pool.unpause(); // owner
        assertFalse(pool.isPaused());
        uint256 endedAt = block.timestamp;

        vm.warp(endedAt + pool.PAUSE_COOLDOWN() - 1);
        vm.prank(guardian);
        vm.expectRevert(Pool.PauseCooldown.selector);
        pool.pause(1 days);
        vm.warp(endedAt + pool.PAUSE_COOLDOWN());
        vm.prank(guardian);
        pool.pause(1 days);
        vm.prank(guardian);
        pool.unpause(); // guardian too
        assertFalse(pool.isPaused());
    }

    function test_unpause_rules() public {
        vm.expectRevert(Pool.NotPaused.selector);
        pool.unpause();
        vm.prank(guardian);
        pool.pause(1 days);
        vm.prank(alice);
        vm.expectRevert(Pool.NotOwnerOrGuardian.selector);
        pool.unpause();
    }

    // ================================================================== guardian is restrict-only

    function test_guardianCannotLoosenAnythingOrMoveFunds() public {
        MockVerifier v = new MockVerifier(true);
        vm.startPrank(guardian);
        vm.expectRevert(Pool.NotOwner.selector);
        pool.setAsset(address(token), true, type(uint128).max, type(uint128).max, type(uint128).max);
        vm.expectRevert(Pool.NotOwner.selector);
        pool.applyAssetChange(address(token));
        vm.expectRevert(Pool.NotOwner.selector);
        pool.setGuardian(alice);
        vm.expectRevert(Pool.NotOwner.selector);
        pool.transferOwnership(guardian);
        vm.expectRevert(Pool.NotOwner.selector);
        pool.scheduleHatch();
        vm.expectRevert(Pool.NotOwner.selector);
        pool.executeHatch();
        vm.expectRevert(Pool.NotOwner.selector);
        pool.cancelHatch();
        vm.expectRevert(Pool.NotHatch.selector);
        pool.hatchPayout(address(token), guardian, 1);
        vm.expectRevert(Pool.NotCanaries.selector);
        pool.triggerHatchFromCanary();
        vm.expectRevert(VerifierRegistry.NotOwner.selector);
        registry.propose(JOINSPLIT, address(v));
        vm.expectRevert(VerifierRegistry.NotOwner.selector);
        registry.execute(JOINSPLIT);
        vm.stopPrank();
        assertEq(token.balanceOf(address(pool)), 500e18);
    }

    function test_guardianCanCancelQueuedLoosening() public {
        pool.setAsset(address(token), true, 2 * CAP, CAPACITY, REFILL);
        (, uint64 eta,,,) = pool.pendingAssets(address(token));
        assertGt(eta, 0);
        vm.prank(alice);
        vm.expectRevert(Pool.NotOwnerOrGuardian.selector);
        pool.cancelAssetChange(address(token));
        vm.prank(guardian);
        pool.cancelAssetChange(address(token));
        vm.warp(block.timestamp + pool.LOOSEN_DELAY());
        vm.expectRevert(Pool.NothingQueued.selector);
        pool.applyAssetChange(address(token));
        (,, uint128 cap,) = pool.assets(address(token));
        assertEq(cap, CAP);
    }

    // ================================================================== governance hatch

    function test_hatch_onlyOwner() public {
        vm.prank(alice);
        vm.expectRevert(Pool.NotOwner.selector);
        pool.scheduleHatch();
    }

    function test_hatch_cannotExecuteEarlyOrUnscheduled() public {
        vm.expectRevert(Pool.HatchNotScheduled.selector);
        pool.executeHatch();
        pool.scheduleHatch();
        vm.expectRevert(Pool.HatchAlreadyScheduled.selector);
        pool.scheduleHatch(); // re-scheduling cannot move the clock
        vm.warp(block.timestamp + pool.HATCH_DELAY() - 1);
        vm.expectRevert(Pool.HatchNotReady.selector);
        pool.executeHatch();
        vm.warp(block.timestamp + 1);
        pool.executeHatch();
        assertEq(pool.hatchTriggeredAt(), block.timestamp);
    }

    function test_hatch_executableOnlyWithinGraceWindow() public {
        pool.scheduleHatch();
        uint256 eta = pool.hatchEta();
        vm.warp(eta + pool.GRACE_PERIOD() - 1);
        vm.expectRevert(Pool.HatchAlreadyScheduled.selector);
        pool.scheduleHatch(); // still live: cannot be re-armed
        vm.warp(eta + pool.GRACE_PERIOD() + 1);
        vm.expectRevert(Pool.HatchExpired.selector);
        pool.executeHatch();
        assertEq(pool.hatchTriggeredAt(), 0);
        _withdraw(1, 1e18); // pool still live

        // Re-arming after expiry restarts the full delay.
        pool.scheduleHatch();
        assertEq(pool.hatchEta(), block.timestamp + pool.HATCH_DELAY());
        vm.expectRevert(Pool.HatchNotReady.selector);
        pool.executeHatch();
        vm.warp(pool.hatchEta() + pool.GRACE_PERIOD()); // last valid second
        pool.executeHatch();
        assertEq(pool.hatchTriggeredAt(), block.timestamp);
    }

    function test_hatch_ownerCanCancelBeforeExecution() public {
        pool.scheduleHatch();
        vm.warp(block.timestamp + 10 days);
        pool.cancelHatch();
        vm.warp(block.timestamp + 10 days);
        vm.expectRevert(Pool.HatchNotScheduled.selector);
        pool.executeHatch();
        _withdraw(1, 1e18); // pool still live
    }

    function test_hatch_recordsRootAndTime() public {
        _withdraw(1, 1e18);
        uint256 root = pool.currentRoot();
        _triggerHatchByGovernance();
        assertEq(pool.hatchRoot(), root);
        assertEq(pool.hatchTriggeredAt(), block.timestamp);
    }

    function test_hatch_irreversibleAndFreezesEverything() public {
        MockVerifier v = new MockVerifier(true);
        registry.propose(JOINSPLIT, address(v)); // queued before the hatch...
        _triggerHatchByGovernance();
        uint256 root = pool.currentRoot();
        uint256 leafCount = pool.nextLeafIndex();
        uint256 t0 = pool.hatchTriggeredAt();

        vm.prank(alice);
        vm.expectRevert(Pool.HatchActive.selector);
        pool.shield(address(token), 1e18, 1, "");
        Pool.Transaction memory t = _mockTx(9, 1, 2, 1e18, bob);
        vm.expectRevert(Pool.HatchActive.selector);
        pool.transact(t);

        vm.expectRevert(VerifierRegistry.HatchTriggered.selector); // ...can never land
        registry.execute(JOINSPLIT);
        vm.expectRevert(VerifierRegistry.HatchTriggered.selector);
        registry.propose(bytes32("SWAP"), address(v));

        vm.expectRevert(Pool.HatchActive.selector);
        pool.cancelHatch();
        vm.expectRevert(Pool.HatchActive.selector);
        pool.scheduleHatch();
        vm.expectRevert(Pool.HatchActive.selector);
        pool.executeHatch();

        // Even after a guardian pause expires and years pass, nothing comes back.
        vm.warp(block.timestamp + 3650 days);
        vm.expectRevert(Pool.HatchActive.selector);
        pool.transact(t);
        assertEq(pool.hatchTriggeredAt(), t0);
        assertEq(pool.hatchRoot(), root);
        assertEq(pool.currentRoot(), root);
        assertEq(pool.nextLeafIndex(), leafCount);
    }

    function test_hatchPayout_onlyHatchAfterTrigger() public {
        vm.prank(address(hatch));
        vm.expectRevert(Pool.HatchNotTriggered.selector);
        pool.hatchPayout(address(token), bob, 1);
        vm.expectRevert(Pool.NotHatch.selector);
        pool.hatchPayout(address(token), bob, 1); // owner
        _triggerHatchByGovernance();
        vm.expectRevert(Pool.NotHatch.selector);
        pool.hatchPayout(address(token), bob, 1);
        vm.prank(address(hatch));
        pool.hatchPayout(address(token), bob, 1);
        assertEq(token.balanceOf(bob), 1);
    }

    function test_canaryTrigger_onlyCanaries() public {
        vm.expectRevert(Pool.NotCanaries.selector);
        pool.triggerHatchFromCanary();
        vm.prank(address(canaries));
        pool.triggerHatchFromCanary();
        uint256 t0 = pool.hatchTriggeredAt();
        assertGt(t0, 0);
        vm.warp(block.timestamp + 1 days);
        vm.prank(address(canaries));
        pool.triggerHatchFromCanary(); // idempotent: first trigger stands
        assertEq(pool.hatchTriggeredAt(), t0);
    }

    // ================================================================== outflow rate limit

    function test_rateLimit_consumesAndRefills() public {
        pool.setAsset(address(token), true, CAP, 100e18, 1e18); // tighten capacity (instant)
        assertEq(pool.availableOutflow(address(token)), 100e18);
        _withdraw(1, 100e18);
        assertEq(pool.availableOutflow(address(token)), 0);
        Pool.Transaction memory t = _mockTx(2, 0, 0, 1, bob);
        vm.expectRevert(Pool.RateLimited.selector);
        pool.transact(t);

        vm.warp(block.timestamp + 10);
        assertEq(pool.availableOutflow(address(token)), 10e18);
        _withdraw(3, 10e18);
        t = _mockTx(4, 0, 0, 1, bob);
        vm.expectRevert(Pool.RateLimited.selector);
        pool.transact(t);

        vm.warp(block.timestamp + 1 hours); // refills up to capacity, no further
        assertEq(pool.availableOutflow(address(token)), 100e18);
        assertEq(token.balanceOf(bob), 110e18);
    }

    function test_rateLimit_feeCountsAsOutflow() public {
        pool.setAsset(address(token), true, CAP, 20e18, 0);
        Pool.Transaction memory t = _mockTx(1, 0, 0, 15e18, bob);
        t.fee = 6e18;
        t.relayer = alice;
        vm.expectRevert(Pool.RateLimited.selector); // 15 + 6 > 20
        pool.transact(t);
        t.fee = 5e18;
        pool.transact(t);
        assertEq(pool.availableOutflow(address(token)), 0);
    }

    function test_rateLimit_zeroOutflowNeedsNoBudget() public {
        pool.setAsset(address(token), true, CAP, 0, 0);
        _withdraw(1, uint128((uint256(500e18) + 47) / 48)); // drain the exit-floor burst (rounded up)
        _forgeTx(2, 7, 8, 0, address(0)); // private transfer: no outflow, never rate-limited
    }

    function test_tighteningIsInstant() public {
        pool.setAsset(address(token), false, 10e18, 50e18, 1e17);
        (bool listed, bool shieldOn, uint128 cap,) = pool.assets(address(token));
        (uint128 capacity, uint128 refill) = pool.outflowLimits(address(token));
        assertTrue(listed);
        assertFalse(shieldOn);
        assertEq(cap, 10e18);
        assertEq(capacity, 50e18);
        assertEq(refill, 1e17);
        assertEq(pool.availableOutflow(address(token)), 50e18);
        (, uint64 eta,,,) = pool.pendingAssets(address(token));
        assertEq(eta, 0, "nothing queued");
    }

    function test_looseningIsDelayed() public {
        pool.setAsset(address(token), true, CAP, 100e18, 1e18);
        _withdraw(1, 100e18);
        pool.setAsset(address(token), true, 2 * CAP, 300e18, 5e18); // all three loosen

        (,, uint128 cap,) = pool.assets(address(token));
        (uint128 capacity, uint128 refill) = pool.outflowLimits(address(token));
        assertEq(cap, CAP);
        assertEq(capacity, 100e18);
        assertEq(refill, 1e18);

        vm.warp(block.timestamp + pool.LOOSEN_DELAY() - 1);
        vm.expectRevert(Pool.TooEarly.selector);
        pool.applyAssetChange(address(token));
        vm.prank(alice); // the cap is still the old one (400 in the pool + 601 > 1000)
        vm.expectRevert(Pool.CapExceeded.selector);
        pool.shield(address(token), 601e18, 1, "");

        vm.warp(block.timestamp + 1);
        pool.applyAssetChange(address(token));
        (,, cap,) = pool.assets(address(token));
        (capacity, refill) = pool.outflowLimits(address(token));
        assertEq(cap, 2 * CAP);
        assertEq(capacity, 300e18);
        assertEq(refill, 5e18);
        _shieldNote(2, 2, 600e18);
    }

    function test_reenablingShieldIsDelayed() public {
        pool.setAsset(address(token), false, CAP, CAPACITY, REFILL); // off: instant
        pool.setAsset(address(token), true, CAP, CAPACITY, REFILL); // on: queued
        vm.prank(alice);
        vm.expectRevert(Pool.ShieldDisabled.selector);
        pool.shield(address(token), 1e18, 1, "");
        vm.warp(block.timestamp + pool.LOOSEN_DELAY());
        pool.applyAssetChange(address(token));
        _shieldNote(2, 2, 1e18);
    }

    function test_mixedChange_tightensNowLoosensLater() public {
        pool.setAsset(address(token), true, CAP / 2, 2 * CAPACITY, REFILL);
        (,, uint128 cap,) = pool.assets(address(token));
        (uint128 capacity,) = pool.outflowLimits(address(token));
        assertEq(cap, CAP / 2, "cap tightened now");
        assertEq(capacity, CAPACITY, "capacity loosening waits");
        vm.warp(block.timestamp + pool.LOOSEN_DELAY());
        pool.applyAssetChange(address(token));
        (,, cap,) = pool.assets(address(token));
        (capacity,) = pool.outflowLimits(address(token));
        assertEq(cap, CAP / 2);
        assertEq(capacity, 2 * CAPACITY);
    }

    function test_newSetAssetReplacesQueue() public {
        pool.setAsset(address(token), true, 2 * CAP, CAPACITY, REFILL);
        pool.setAsset(address(token), true, CAP, CAPACITY / 2, REFILL); // tighten only: queue dropped
        (, uint64 eta,,,) = pool.pendingAssets(address(token));
        assertEq(eta, 0);
        // and a new loosening restarts the clock
        pool.setAsset(address(token), true, 2 * CAP, CAPACITY, REFILL);
        uint256 t1 = block.timestamp;
        vm.warp(t1 + 1 days);
        pool.setAsset(address(token), true, 3 * CAP, CAPACITY, REFILL);
        vm.warp(t1 + pool.LOOSEN_DELAY());
        vm.expectRevert(Pool.TooEarly.selector);
        pool.applyAssetChange(address(token));
    }

    function test_fuzz_looseningNeverAppliesEarly(uint128 newCap, uint256 dt) public {
        newCap = uint128(bound(newCap, uint256(CAP) + 1, type(uint128).max));
        dt = bound(dt, 0, pool.LOOSEN_DELAY() - 1);
        pool.setAsset(address(token), true, newCap, CAPACITY, REFILL);
        vm.warp(block.timestamp + dt);
        vm.expectRevert(Pool.TooEarly.selector);
        pool.applyAssetChange(address(token));
        (,, uint128 cap,) = pool.assets(address(token));
        assertEq(cap, CAP);
    }

    function test_firstListingIsImmediate() public {
        address t2 = address(new MockVerifier(true)); // any contract address works as a "token" id here
        pool.setAsset(t2, true, 5, 6, 7);
        (bool listed, bool on, uint128 cap,) = pool.assets(t2);
        (uint128 capacity, uint128 refill) = pool.outflowLimits(t2);
        assertTrue(listed && on);
        assertEq(cap, 5);
        assertEq(capacity, 6);
        assertEq(refill, 7);
    }

    function test_queuedLoosening_appliesUntilGraceEnds() public {
        pool.setAsset(address(token), true, 2 * CAP, CAPACITY, REFILL);
        (, uint64 eta,,,) = pool.pendingAssets(address(token));
        vm.warp(uint256(eta) + pool.GRACE_PERIOD()); // last valid second
        pool.applyAssetChange(address(token));
        (,, uint128 cap,) = pool.assets(address(token));
        assertEq(cap, 2 * CAP);
    }

    function test_queuedLoosening_expiresAndMustBeRequeued() public {
        pool.setAsset(address(token), true, 2 * CAP, CAPACITY, REFILL);
        (, uint64 eta,,,) = pool.pendingAssets(address(token));
        vm.warp(uint256(eta) + pool.GRACE_PERIOD() + 1);
        vm.expectRevert(Pool.ChangeExpired.selector);
        pool.applyAssetChange(address(token));
        (,, uint128 cap,) = pool.assets(address(token));
        assertEq(cap, CAP, "a stale loosening never lands");

        // Re-queueing restarts the full delay.
        pool.setAsset(address(token), true, 2 * CAP, CAPACITY, REFILL);
        (, eta,,,) = pool.pendingAssets(address(token));
        assertEq(eta, block.timestamp + pool.LOOSEN_DELAY());
        vm.expectRevert(Pool.TooEarly.selector);
        pool.applyAssetChange(address(token));
        vm.warp(eta);
        pool.applyAssetChange(address(token));
        (,, cap,) = pool.assets(address(token));
        assertEq(cap, 2 * CAP);
    }

    // ------------------------------------------------------------------ accounted balance

    function _accounted() internal view returns (uint256 a) {
        (,,, a) = pool.assets(address(token));
    }

    function test_accounted_tracksShieldsAndOutflows() public {
        assertEq(_accounted(), 500e18);
        Pool.Transaction memory t = _mockTx(1, 0, 0, 90e18, bob);
        t.fee = 10e18;
        t.relayer = alice;
        pool.transact(t);
        assertEq(_accounted(), 400e18, "publicOut and fee both leave");
        _forgeTx(2, 7, 8, 0, address(0)); // private transfer: unchanged
        assertEq(_accounted(), 400e18);
        _shieldNote(2, 2, 50e18);
        assertEq(_accounted(), 450e18);
    }

    function test_accounted_donationDoesNotFillCap() public {
        token.mint(address(pool), 10_000e18); // direct transfer, bypasses shield
        assertEq(_accounted(), 500e18, "donations are not accounted");
        _shieldNote(2, 2, 500e18); // the cap still has 500 of headroom
        vm.prank(alice);
        vm.expectRevert(Pool.CapExceeded.selector);
        pool.shield(address(token), 1, 1, "");
    }

    function test_accounted_saturatesInsteadOfReverting() public {
        token.mint(address(pool), 1_000e18); // non-note-backed extra balance
        _withdraw(1, 600e18); // more than accounted (only a forged proof could do this)
        assertEq(_accounted(), 0, "saturates at 0");
        assertEq(token.balanceOf(bob), 600e18);
        _shieldNote(2, 2, 1e18); // and the pool keeps working
        assertEq(_accounted(), 1e18);
    }

    function test_shield_rejectsAccountedAboveUint112() public {
        pool.setAsset(address(token), true, type(uint128).max, CAPACITY, REFILL);
        vm.warp(block.timestamp + pool.LOOSEN_DELAY());
        pool.applyAssetChange(address(token));
        uint128 headroom = uint128(type(uint112).max - 500e18);
        token.mint(alice, uint256(headroom) + 1);
        vm.prank(alice);
        vm.expectRevert(Pool.CapExceeded.selector);
        pool.shield(address(token), headroom + 1, 1, "");
        _shieldNote(2, 2, headroom);
        assertEq(_accounted(), type(uint112).max);
    }

    // ------------------------------------------------------------------ exit floor: no setting freezes withdrawals

    function test_exitFloor_ownerCannotFreezeWithdrawals() public {
        pool.setAsset(address(token), false, 0, 0, 0); // the tightest possible settings, all instant
        uint256 bal = token.balanceOf(address(pool));
        uint256 burst = (bal + 47) / 48; // rounded up: never 0 while anything is left
        assertEq(pool.availableOutflow(address(token)), burst, "burst floor = 1h of floor refill");
        _withdraw(1, uint128(burst));
        vm.warp(block.timestamp + 1 hours);
        assertApproxEqAbs(pool.availableOutflow(address(token)), (bal - burst) / 48, 1e15);
    }

    function test_exitFloor_wholePoolDrainsWithinAWeek() public {
        pool.setAsset(address(token), false, 0, 0, 0);
        uint256 start = token.balanceOf(address(pool));
        for (uint256 h; h < 7 * 24; ++h) {
            vm.warp(block.timestamp + 1 hours);
            _withdraw(100 + h, uint128(pool.availableOutflow(address(token))));
        }
        // e^(-7d / 2d) ~ 3%: at least 95% of the asset got out at the strictest settings.
        assertLt(token.balanceOf(address(pool)), start * 5 / 100);
    }

    function test_exitFloor_issuerBurnLowersFloor() public {
        pool.setAsset(address(token), false, 0, 0, 0);
        deal(address(token), address(pool), 48e18); // issuer burns/freezes 452 of the pool's 500
        assertEq(pool.availableOutflow(address(token)), 1e18, "floor follows min(accounted, balance)");
    }

    function test_exitFloor_tinyBalanceNeverRoundsToZero() public {
        _withdraw(1, 500e18 - 5); // 5 raw units left (e.g. 0.000005 of a 6-decimal token)
        pool.setAsset(address(token), false, 0, 0, 0);
        assertEq(pool.availableOutflow(address(token)), 1, "ceil: 1 unit, not 0");
        for (uint256 i; i < 5; ++i) {
            _withdraw(10 + i, 1);
            vm.warp(block.timestamp + 1);
        }
        assertEq(token.balanceOf(address(pool)), 0, "fully drained at 0/0 limits");
        assertEq(_accounted(), 0);
    }
}

/// Regression for the review PoC "donation inflates the exit floor": a direct transfer to the pool
/// used to scale the floor (b = balanceOf) so a forged-proof drain ran ~10x faster than configured.
/// The floor now uses min(accounted, balanceOf) and accounted ignores donations.
contract ExitFloorDonationTest is V1Fixture {
    address attacker = makeAddr("attacker");

    function setUp() public {
        vm.warp(1_700_000_000);
        _deployMockSystem(address(0xB0B0), Canaries(payable(address(0))));
    }

    function test_donationDoesNotInflateExitFloor() public {
        _shieldNote(1, 1, 480e18); // honest TVL
        pool.setAsset(address(token), true, CAP, 0, 0); // strictest outflow settings, applied at once
        vm.warp(block.timestamp + 1 hours);
        assertEq(pool.availableOutflow(address(token)), 10e18, "floor = 480/48");

        // Attacker (who can forge proofs) donates 9x TVL straight to the pool.
        token.mint(attacker, 4_320e18);
        vm.prank(attacker);
        token.transfer(address(pool), 4_320e18);
        assertEq(pool.availableOutflow(address(token)), 10e18, "donation does not move the floor");

        // The 100e18 forged withdrawal the PoC made now exceeds the budget.
        Pool.Transaction memory t = _mockTx(7, 0, 0, 100e18, attacker);
        vm.expectRevert(Pool.RateLimited.selector);
        pool.transact(t);

        // Draining at the floor's pace for the PoC's ~4 hours gets only ~5 bursts.
        _forgeTx(8, 0, 0, uint128(pool.availableOutflow(address(token))), attacker);
        for (uint256 i; i < 4; ++i) {
            vm.warp(block.timestamp + 1 hours);
            _forgeTx(100 + i, 0, 0, uint128(pool.availableOutflow(address(token))), attacker);
        }
        assertLt(token.balanceOf(attacker), 50e18, "was > 479e18 before the fix");
        (,,, uint112 accounted) = pool.assets(address(token));
        assertGt(accounted, 430e18);
    }
}
