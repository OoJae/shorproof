// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {Test} from "forge-std/Test.sol";
import {Pool} from "../src/Pool.sol";
import {VerifierRegistry} from "../src/verifiers/VerifierRegistry.sol";
import {Canaries} from "../src/emergency/Canaries.sol";
import {MockVerifier} from "./mocks/MockVerifier.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {V1Fixture} from "./helpers/V1Fixture.sol";

// =====================================================================================================
// 1. The guardian can only restrict.
// =====================================================================================================

/// Drives the GUARDIAN only (plus time). Every owner-level power is also attempted as the guardian;
/// any success is recorded as an escalation.
contract GuardianHandler is Test {
    Pool immutable pool;
    VerifierRegistry immutable registry;
    address immutable guardian;
    address immutable token;

    bool public escalated;
    bool public cooldownViolated;
    bool public overlongPause;
    uint256 public ghostPauseEnd; // our own model of when the last pause ended / ends
    uint256 public pauses;

    constructor(Pool pool_, VerifierRegistry registry_, address guardian_, address token_) {
        pool = pool_;
        registry = registry_;
        guardian = guardian_;
        token = token_;
    }

    function pause(uint256 d) external {
        d = bound(d, 0, 10 days);
        vm.prank(guardian);
        try pool.pause(d) {
            if (d > 7 days || d == 0) overlongPause = true;
            if (pauses != 0 && block.timestamp < ghostPauseEnd + 7 days) cooldownViolated = true;
            ghostPauseEnd = block.timestamp + d;
            ++pauses;
        } catch {}
    }

    function unpause() external {
        vm.prank(guardian);
        try pool.unpause() {
            ghostPauseEnd = block.timestamp;
        } catch {}
    }

    function cancelVerifierProposal() external {
        vm.prank(guardian);
        try registry.cancel("JOINSPLIT") {} catch {}
    }

    function cancelAssetChange() external {
        vm.prank(guardian);
        try pool.cancelAssetChange(token) {} catch {}
    }

    function warp(uint256 dt) external {
        vm.warp(block.timestamp + bound(dt, 0, 10 days));
    }

    function tryOwnerPower(uint8 which, uint128 x) external {
        vm.startPrank(guardian);
        bool ok;
        which %= 12;
        if (which == 0) (ok,) = address(pool).call(abi.encodeCall(Pool.setAsset, (token, true, x, x, x)));
        if (which == 1) (ok,) = address(pool).call(abi.encodeCall(Pool.applyAssetChange, (token)));
        if (which == 2) (ok,) = address(pool).call(abi.encodeCall(Pool.setGuardian, (address(uint160(x)))));
        if (which == 3) (ok,) = address(pool).call(abi.encodeCall(Pool.transferOwnership, (guardian)));
        if (which == 4) (ok,) = address(pool).call(abi.encodeCall(Pool.scheduleHatch, ()));
        if (which == 5) (ok,) = address(pool).call(abi.encodeCall(Pool.executeHatch, ()));
        if (which == 6) (ok,) = address(pool).call(abi.encodeCall(Pool.cancelHatch, ()));
        if (which == 7) (ok,) = address(pool).call(abi.encodeCall(Pool.hatchPayout, (token, guardian, x)));
        if (which == 8) (ok,) = address(pool).call(abi.encodeCall(Pool.triggerHatchFromCanary, ()));
        if (which == 9) {
            (ok,) = address(registry).call(abi.encodeCall(VerifierRegistry.execute, ("JOINSPLIT")));
        }
        if (which == 10) {
            (ok,) =
                address(registry).call(abi.encodeCall(VerifierRegistry.propose, ("SWAP", address(registry))));
        }
        if (which == 11) (ok,) = address(pool).call(abi.encodeCall(Pool.acceptOwnership, ()));
        vm.stopPrank();
        if (ok) escalated = true;
    }
}

contract GuardianRestrictOnlyInvariant is V1Fixture {
    GuardianHandler handler;
    uint256 balance0;
    address verifier0;
    bool shield0;
    uint128 cap0;
    uint128 capacity0;
    uint128 refill0;

    function setUp() public {
        vm.warp(1_700_000_000);
        _deployMockSystem(address(0xB004), Canaries(payable(address(0))));
        _shieldNote(1, 1, 300e18);
        // Owner queues a verifier change and an asset loosening, so cancels have something to hit.
        registry.propose(JOINSPLIT, address(new MockVerifier(false)));
        pool.setAsset(address(token), true, 2 * CAP, 2 * CAPACITY, 2 * REFILL);

        balance0 = token.balanceOf(address(pool));
        verifier0 = registry.verifierOf(JOINSPLIT);
        (, shield0, cap0,) = pool.assets(address(token));
        (capacity0, refill0) = pool.outflowLimits(address(token));

        handler = new GuardianHandler(pool, registry, guardian, address(token));
        targetContract(address(handler));
    }

    function invariant_guardianOnlyRestricts() public view {
        assertFalse(handler.escalated(), "guardian used an owner power");
        assertFalse(handler.cooldownViolated(), "pause without the 7-day exit window");
        assertFalse(handler.overlongPause(), "pause longer than MAX_PAUSE");
        assertLe(pool.pausedUntil(), block.timestamp + pool.MAX_PAUSE());

        // Nothing loosened, nothing new queued, nothing moved.
        (bool listed, bool shieldOn, uint128 cap,) = pool.assets(address(token));
        (uint128 capacity, uint128 refill) = pool.outflowLimits(address(token));
        assertTrue(listed);
        assertEq(shieldOn, shield0);
        assertEq(cap, cap0);
        assertEq(capacity, capacity0);
        assertEq(refill, refill0);
        (address pv,) = registry.proposals("SWAP");
        assertEq(pv, address(0));
        assertEq(registry.verifierOf(JOINSPLIT), verifier0);
        assertEq(token.balanceOf(address(pool)), balance0);
        assertEq(pool.owner(), address(this));
        assertEq(pool.guardian(), guardian);
        assertEq(pool.hatchTriggeredAt(), 0);
        assertEq(pool.hatchEta(), 0);
    }
}

// =====================================================================================================
// 2. The hatch can never be un-triggered (and the tree/verifier freeze with it).
// =====================================================================================================

/// Drives everyone: owner (the test contract), guardian, depositors, a broken verifier, canaries.
contract ChaosHandler is Test {
    Pool immutable pool;
    VerifierRegistry immutable registry;
    MockERC20 immutable token;
    address immutable owner;
    address immutable guardian;
    address immutable canaries;
    address immutable alice;
    uint256 nonce;

    uint256 public ghostTriggeredAt;
    uint256 public ghostRoot;
    uint256 public ghostLeaves;
    address public ghostVerifier;
    bool public unTriggered;
    bool public windowViolated; // a timelocked change landed outside [eta, eta + GRACE_PERIOD]

    constructor(
        Pool pool_,
        VerifierRegistry registry_,
        MockERC20 token_,
        address owner_,
        address guardian_,
        address alice_
    ) {
        pool = pool_;
        registry = registry_;
        token = token_;
        owner = owner_;
        guardian = guardian_;
        canaries = pool_.canaries();
        alice = alice_;
    }

    modifier record() {
        _;
        uint256 t = pool.hatchTriggeredAt();
        if (ghostTriggeredAt == 0 && t != 0) {
            ghostTriggeredAt = t;
            ghostRoot = pool.hatchRoot();
            ghostLeaves = pool.nextLeafIndex();
            ghostVerifier = registry.verifierOf("JOINSPLIT");
        } else if (ghostTriggeredAt != 0 && t != ghostTriggeredAt) {
            unTriggered = true;
        }
    }

    function shield(uint128 amount) external record {
        amount = uint128(bound(amount, 1, 10e18));
        vm.prank(alice);
        try pool.shield(address(token), amount, ++nonce, "") {} catch {}
    }

    function forgedTransact(uint128 out) external record {
        Pool.Transaction memory t;
        t.root = pool.currentRoot();
        t.nullifiers = [++nonce, ++nonce];
        t.commitments = [++nonce, ++nonce];
        t.token = address(token);
        t.publicOut = uint128(bound(out, 0, 1e18));
        t.recipient = alice;
        t.deadline = type(uint64).max;
        try pool.transact(t) {} catch {}
    }

    function ownerSetAsset(uint128 cap, uint128 capacity, uint128 refill, bool on) external record {
        vm.prank(owner);
        try pool.setAsset(address(token), on, cap, capacity, refill) {} catch {}
    }

    function ownerApplyAsset() external record {
        (, uint64 eta,,,) = pool.pendingAssets(address(token));
        vm.prank(owner);
        try pool.applyAssetChange(address(token)) {
            if (block.timestamp < eta || block.timestamp > uint256(eta) + 7 days) windowViolated = true;
        } catch {}
    }

    /// Direct transfer to the pool (not a shield): must not count as note-backed.
    function donate(uint128 amount) external record {
        token.mint(address(pool), bound(amount, 0, 1_000e18));
    }

    function ownerHatch(uint8 op) external record {
        vm.startPrank(owner);
        op %= 3;
        if (op == 0) {
            try pool.scheduleHatch() {} catch {}
        }
        if (op == 1) {
            try pool.cancelHatch() {} catch {}
        }
        if (op == 2) {
            try pool.executeHatch() {} catch {}
        }
        vm.stopPrank();
    }

    function ownerVerifier(uint8 op) external record {
        vm.startPrank(owner);
        op %= 3;
        if (op == 0) {
            try registry.propose("JOINSPLIT", address(this)) {} catch {}
        }
        if (op == 1) {
            (, uint64 eta) = registry.proposals("JOINSPLIT");
            try registry.execute("JOINSPLIT") {
                if (block.timestamp < eta || block.timestamp > uint256(eta) + 7 days) windowViolated = true;
            } catch {}
        }
        if (op == 2) {
            try registry.cancel("JOINSPLIT") {} catch {}
        }
        vm.stopPrank();
    }

    function guardianPause(uint256 d, bool un) external record {
        d = bound(d, 1, 7 days); // before the prank: bound() logs via a call
        vm.prank(guardian);
        if (un) {
            try pool.unpause() {} catch {}
        } else {
            try pool.pause(d) {} catch {}
        }
    }

    function canaryTrigger() external record {
        vm.prank(canaries);
        pool.triggerHatchFromCanary();
    }

    function warp(uint256 dt) external record {
        vm.warp(block.timestamp + bound(dt, 0, 20 days));
    }
}

contract HatchIrreversibleInvariant is V1Fixture {
    ChaosHandler handler;

    function setUp() public {
        vm.warp(1_700_000_000);
        _deployMockSystem(address(0xB005), Canaries(payable(address(0))));
        handler = new ChaosHandler(pool, registry, token, address(this), guardian, alice);
        bytes4[] memory sel = new bytes4[](10);
        sel[0] = ChaosHandler.shield.selector;
        sel[1] = ChaosHandler.forgedTransact.selector;
        sel[2] = ChaosHandler.ownerSetAsset.selector;
        sel[3] = ChaosHandler.ownerHatch.selector;
        sel[4] = ChaosHandler.ownerVerifier.selector;
        sel[5] = ChaosHandler.guardianPause.selector;
        sel[6] = ChaosHandler.canaryTrigger.selector;
        sel[7] = ChaosHandler.warp.selector;
        sel[8] = ChaosHandler.ownerApplyAsset.selector;
        sel[9] = ChaosHandler.donate.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: sel}));
        targetContract(address(handler));
    }

    /// forge-config: default.invariant.runs = 48
    /// forge-config: default.invariant.depth = 40
    function invariant_hatchNeverUntriggered() public view {
        assertFalse(handler.unTriggered(), "hatch trigger time changed");
        if (handler.ghostTriggeredAt() == 0) return;
        assertEq(pool.hatchTriggeredAt(), handler.ghostTriggeredAt());
        assertEq(pool.hatchRoot(), handler.ghostRoot(), "hatch root moved");
        assertEq(pool.currentRoot(), handler.ghostRoot(), "tree changed after the hatch");
        assertEq(pool.nextLeafIndex(), handler.ghostLeaves(), "leaf inserted after the hatch");
        assertEq(registry.verifierOf(JOINSPLIT), handler.ghostVerifier(), "verifier changed after the hatch");
    }

    /// forge-config: default.invariant.runs = 48
    /// forge-config: default.invariant.depth = 40
    function invariant_timelocksOnlyLandInsideTheirWindow() public view {
        assertFalse(handler.windowViolated(), "change applied before eta or after eta + GRACE_PERIOD");
    }

    /// forge-config: default.invariant.runs = 48
    /// forge-config: default.invariant.depth = 40
    function invariant_accountedIsBackedAndFloorIgnoresDonations() public view {
        (,,, uint112 accounted) = pool.assets(address(token));
        uint256 bal = token.balanceOf(address(pool));
        assertLe(accounted, bal, "accounted exceeds the real balance");
        if (pool.hatchTriggeredAt() != 0) return;
        // The floor is computed from accounted, never from (possibly donated) balance.
        (uint128 capacity,) = pool.outflowLimits(address(token));
        uint256 floorBurst = accounted == 0 ? 0 : (uint256(accounted) - 1) / 48 + 1;
        uint256 bound_ = capacity > floorBurst ? capacity : floorBurst;
        assertLe(pool.availableOutflow(address(token)), bound_, "outflow budget above max(capacity, floor)");
    }
}
