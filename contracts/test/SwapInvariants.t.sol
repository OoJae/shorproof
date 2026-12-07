// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {Test} from "forge-std/Test.sol";
import {Pool} from "../src/Pool.sol";
import {VerifierRegistry} from "../src/verifiers/VerifierRegistry.sol";
import {Canaries} from "../src/emergency/Canaries.sol";
import {Hatch} from "../src/emergency/Hatch.sol";
import {IPoolEmergency} from "../src/interfaces/IPoolEmergency.sol";
import {ISwapAdapter} from "../src/interfaces/ISwapAdapter.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockVerifier} from "./mocks/MockVerifier.sol";

/// Swaps under the worst case: the SWAP and JOINSPLIT verifiers accept anything (a forged-proof world,
/// e.g. a leaked BN254 trapdoor) and the adapter is scripted to behave or misbehave. Whatever the
/// proofs claim, the Pool's own checks must hold: measured amounts, accounting backed by real
/// balances, one-time nullifiers and tickets, the route allowlist changing only through its timelock
/// (or a restrict-only removal), nothing while paused, and a frozen tree after the hatch.
contract ScriptedAdapter is ISwapAdapter {
    /// 0 honest (mints amountIn * rateBps / 1e4 of tokenOut to the pool)
    /// 1 keeps the input, returns nothing
    /// 2 re-enters the pool
    /// 3 refunds half the input to the pool (the pool must see exactly amountIn leave)
    /// 4 honest output, then tries to pull extra tokenIn from the pool
    uint8 public mode;
    uint256 public rateBps = 10_000;

    function set(uint8 mode_, uint256 rateBps_) external {
        mode = mode_ % 5;
        rateBps = rateBps_;
    }

    function swap(address tokenIn, address tokenOut, uint256 amountIn, bytes calldata)
        external
        returns (uint256 out)
    {
        if (mode == 1) return 0;
        if (mode == 2) {
            Pool(msg.sender).shield(tokenOut, 1, 1, "");
            return 0;
        }
        if (mode == 3) MockERC20(tokenIn).transfer(msg.sender, amountIn / 2);
        out = amountIn * rateBps / 10_000;
        MockERC20(tokenOut).mint(msg.sender, out);
        if (mode == 4) MockERC20(tokenIn).transferFrom(msg.sender, address(this), 1);
    }
}

contract SwapChaosHandler is Test {
    Pool immutable pool;
    MockERC20 immutable a;
    MockERC20 immutable b;
    ScriptedAdapter immutable adapter;
    address immutable owner;
    address immutable guardian;
    address immutable canaries;
    address immutable alice;
    address immutable relayer;
    bytes[3] routes;
    uint256 nonce;
    uint256 lastTicket;
    uint256 lastNullifier;

    // Ghost model.
    mapping(bytes32 => bool) public ghostAllowed;
    mapping(uint256 => bool) ghostTicket;
    mapping(uint256 => bool) ghostNullifier;
    uint256 public ghostTriggeredAt;
    uint256 public ghostRoot;
    uint256 public ghostLeaves;
    uint256 public swaps;

    // Violations.
    bool public escalated; // a non-owner added a route, or a non-owner/guardian touched routes
    bool public windowViolated; // a route landed outside [eta, eta + GRACE_PERIOD]
    bool public ticketReused;
    bool public nullifierReused;
    bool public swapWhileClosed; // paused, hatched, past deadline, wrong epoch, or route not allowed
    bool public outputBelowMin;
    bool public accountingBroken; // balances or `accounted` moved by anything but the measured amounts
    bool public unTriggered;

    constructor(
        Pool pool_,
        MockERC20 a_,
        MockERC20 b_,
        ScriptedAdapter adapter_,
        address owner_,
        address guardian_,
        address alice_
    ) {
        pool = pool_;
        a = a_;
        b = b_;
        adapter = adapter_;
        owner = owner_;
        guardian = guardian_;
        canaries = pool_.canaries();
        alice = alice_;
        relayer = makeAddr("relayer");
        routes[0] = abi.encode("route", address(a_), address(b_), uint24(3000));
        routes[1] = abi.encode("route", address(a_), address(b_), uint24(500));
        routes[2] = abi.encode("route", address(b_), address(a_), uint24(1));
    }

    /// setUp allowlists route 0 through the timelock before fuzzing starts.
    function markInitialRoute() external {
        ghostAllowed[keccak256(routes[0])] = true;
    }

    function routeBytes(uint256 i) external view returns (bytes memory) {
        return routes[i % 3];
    }

    modifier record() {
        _;
        uint256 t = pool.hatchTriggeredAt();
        if (ghostTriggeredAt == 0 && t != 0) {
            ghostTriggeredAt = t;
            ghostRoot = pool.hatchRoot();
            ghostLeaves = pool.nextLeafIndex();
        } else if (ghostTriggeredAt != 0 && t != ghostTriggeredAt) {
            unTriggered = true;
        }
    }

    function _tok(bool first) private view returns (MockERC20) {
        return first ? a : b;
    }

    // ------------------------------------------------------------------ users

    function shield(bool first, uint128 amount) external record {
        amount = uint128(bound(amount, 1, 20e18));
        vm.prank(alice);
        try pool.shield(address(_tok(first)), amount, ++nonce % 1e70, "") {} catch {}
    }

    function donate(bool first, uint128 amount) external record {
        _tok(first).mint(address(pool), bound(amount, 0, 1_000e18));
    }

    /// Each `*Dice` picks the invalid variant 1 time in 8, so most attempts are valid and land.
    struct SwapArgs {
        bool aToB;
        uint128 amountIn;
        uint128 fee;
        uint128 minOut;
        uint8 routeIx;
        uint8 epochDice;
        uint8 ticketDice;
        uint8 nullifierDice;
        uint8 adapterDice;
        uint16 rateBps;
        uint8 deadlineDice;
        uint8 minOutDice;
    }

    function forgedSwap(SwapArgs memory x) external record {
        x.amountIn = uint128(bound(x.amountIn, 0, 30e18));
        x.fee = uint128(bound(x.fee, 0, 1e18));
        uint256 rate = bound(x.rateBps, 5_000, 20_000);
        uint256 expectOut = uint256(x.amountIn) * rate / 10_000;
        x.minOut = x.minOutDice % 8 == 0
            ? uint128(bound(x.minOut, 0, 40e18))
            : uint128(bound(x.minOut, 0, expectOut));
        adapter.set(x.adapterDice % 8 == 0 ? 1 + x.adapterDice / 8 % 4 : 0, rate);
        bool expired = x.deadlineDice % 8 == 0;
        bool reuseTicket = x.ticketDice % 8 == 0;
        bool reuseNullifier = x.nullifierDice % 8 == 0;

        Pool.SwapTx memory s;
        s.proof = hex"00";
        s.root = pool.currentRoot();
        s.nullifiers = [reuseNullifier && lastNullifier != 0 ? lastNullifier : ++nonce, ++nonce];
        s.changeCommitment = ++nonce;
        s.outPartial = ++nonce;
        s.tokenIn = address(_tok(x.aToB));
        s.tokenOut = address(_tok(!x.aToB));
        s.amountIn = x.amountIn;
        s.minAmountOut = x.minOut;
        s.fee = x.fee;
        s.route = routes[x.routeIx % 4 == 3 ? 1 + x.routeIx / 4 % 2 : 0];
        uint256 day = block.timestamp / 1 days;
        s.epoch = uint32(x.epochDice % 8 != 0 ? day : x.epochDice / 8 % 2 == 0 ? day + 1 : day - 1);
        s.ticket = reuseTicket && lastTicket != 0 ? lastTicket : ++nonce;
        s.relayer = relayer;
        s.deadline = expired ? uint64(block.timestamp - 1) : uint64(block.timestamp + 1 hours);

        bool allowed = pool.routeAllowed(keccak256(s.route));
        bool closed = pool.isPaused() || pool.hatchTriggeredAt() != 0;
        uint256[4] memory before = [
            MockERC20(s.tokenIn).balanceOf(address(pool)),
            MockERC20(s.tokenOut).balanceOf(address(pool)),
            _accounted(s.tokenIn),
            _accounted(s.tokenOut)
        ];
        uint256 leaves0 = pool.nextLeafIndex();

        try pool.swap(s) returns (uint256 out) {
            ++swaps;
            if (closed || !allowed || s.epoch != day || expired) swapWhileClosed = true;
            if (ghostTicket[s.ticket]) ticketReused = true;
            if (ghostNullifier[s.nullifiers[0]] || ghostNullifier[s.nullifiers[1]]) nullifierReused = true;
            ghostTicket[s.ticket] = true;
            ghostNullifier[s.nullifiers[0]] = ghostNullifier[s.nullifiers[1]] = true;
            lastTicket = s.ticket;
            lastNullifier = s.nullifiers[0];
            if (out < s.minAmountOut || out == 0) outputBelowMin = true;

            uint256 spent = uint256(s.amountIn) + s.fee;
            if (MockERC20(s.tokenIn).balanceOf(address(pool)) != before[0] - spent) accountingBroken = true;
            if (MockERC20(s.tokenOut).balanceOf(address(pool)) != before[1] + out) accountingBroken = true;
            if (_accounted(s.tokenIn) != (before[2] > spent ? before[2] - spent : 0)) {
                accountingBroken = true;
            }
            if (_accounted(s.tokenOut) != before[3] + out) accountingBroken = true;
            if (pool.nextLeafIndex() != leaves0 + 2) accountingBroken = true;
        } catch {}
    }

    /// A forged unshield of either token (the joinsplit verifier accepts anything too).
    function forgedTransact(bool first, uint128 out, bool reuseNullifier) external record {
        Pool.Transaction memory t;
        t.root = pool.currentRoot();
        t.nullifiers = [reuseNullifier && lastNullifier != 0 ? lastNullifier : ++nonce, ++nonce];
        t.commitments = [++nonce, ++nonce];
        t.token = address(_tok(first));
        t.publicOut = uint128(bound(out, 0, 5e18));
        t.recipient = alice;
        t.deadline = type(uint64).max;
        try pool.transact(t) {
            if (ghostNullifier[t.nullifiers[0]] || ghostNullifier[t.nullifiers[1]]) nullifierReused = true;
            ghostNullifier[t.nullifiers[0]] = ghostNullifier[t.nullifiers[1]] = true;
            lastNullifier = t.nullifiers[0];
        } catch {}
    }

    // ------------------------------------------------------------------ routes

    function ownerQueueRoute(uint8 i) external record {
        vm.prank(owner);
        pool.queueRoute(routes[i % 3]);
    }

    function ownerApplyRoute(uint8 i) external record {
        bytes32 id = keccak256(routes[i % 3]);
        uint256 eta = pool.routeEta(id);
        vm.prank(owner);
        try pool.applyRoute(routes[i % 3]) {
            if (eta == 0 || block.timestamp < eta || block.timestamp > eta + pool.GRACE_PERIOD()) {
                windowViolated = true;
            }
            ghostAllowed[id] = true;
        } catch {}
    }

    function removeRoute(uint8 i, uint8 who) external record {
        bytes32 id = keccak256(routes[i % 3]);
        address caller = who % 3 == 0 ? owner : who % 3 == 1 ? guardian : alice;
        vm.prank(caller);
        try pool.removeRoute(id) {
            if (caller == alice) escalated = true;
            ghostAllowed[id] = false;
        } catch {}
    }

    /// The guardian and outsiders try to add routes; any success is an escalation.
    function tryAddRoute(uint8 i, bool asGuardian, bool apply_) external record {
        vm.prank(asGuardian ? guardian : alice);
        (bool ok,) = address(pool)
            .call(
                apply_
                    ? abi.encodeCall(Pool.applyRoute, (routes[i % 3]))
                    : abi.encodeCall(Pool.queueRoute, (routes[i % 3]))
            );
        if (ok) escalated = true;
    }

    // ------------------------------------------------------------------ emergency + time

    function guardianPause(uint256 d, bool un) external record {
        d = bound(d, 1, 7 days);
        vm.prank(guardian);
        if (un) {
            try pool.unpause() {} catch {}
        } else {
            try pool.pause(d) {} catch {}
        }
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

    function canaryTrigger(uint8 dice) external record {
        if (dice % 16 != 0) return; // rare, so most runs exercise swaps before the hatch
        vm.prank(canaries);
        pool.triggerHatchFromCanary();
    }

    function warp(uint256 dt) external record {
        vm.warp(block.timestamp + bound(dt, 0, 3 days));
    }

    function _accounted(address t) private view returns (uint256 acc) {
        (,,, acc) = pool.assets(t);
    }
}

contract SwapInvariants is Test {
    Pool pool;
    MockERC20 a;
    MockERC20 b;
    ScriptedAdapter adapter;
    SwapChaosHandler handler;
    address guardian = makeAddr("guardian");
    address alice = makeAddr("alice");

    function setUp() public {
        vm.warp(1_700_000_000);
        address poolAddr = address(0xB00C);
        adapter = new ScriptedAdapter();
        bytes32[] memory ids = new bytes32[](3);
        address[] memory vs = new address[](3);
        (ids[0], vs[0]) = ("JOINSPLIT", address(new MockVerifier(true)));
        (ids[1], vs[1]) = ("SWAP", address(new MockVerifier(true)));
        (ids[2], vs[2]) = ("SWAP_ADAPTER", address(adapter));
        VerifierRegistry registry = new VerifierRegistry(poolAddr, ids, vs);
        Canaries canaries = new Canaries(IPoolEmergency(poolAddr));
        Hatch hatch = new Hatch(IPoolEmergency(poolAddr));
        deployCodeTo(
            "Pool.sol:Pool", abi.encode(registry, address(canaries), address(hatch), address(this)), poolAddr
        );
        pool = Pool(poolAddr);
        pool.setGuardian(guardian);

        a = new MockERC20();
        b = new MockERC20();
        pool.setAsset(address(a), true, 1_000e18, 100e18, 1e15);
        pool.setAsset(address(b), true, 1_000e18, 100e18, 1e15);
        for (uint256 i; i < 2; ++i) {
            MockERC20 t = i == 0 ? a : b;
            t.mint(alice, 1_000_000e18);
            vm.prank(alice);
            t.approve(address(pool), type(uint256).max);
        }

        handler = new SwapChaosHandler(pool, a, b, adapter, address(this), guardian, alice);
        // Route 0 starts allowed (through its timelock) and both tokens hold notes, so swaps are
        // reachable from the first call.
        pool.queueRoute(handler.routeBytes(0));
        vm.warp(block.timestamp + pool.LOOSEN_DELAY());
        pool.applyRoute(handler.routeBytes(0));
        handler.markInitialRoute();
        vm.startPrank(alice);
        pool.shield(address(a), 200e18, 11, "");
        pool.shield(address(b), 200e18, 12, "");
        vm.stopPrank();

        bytes4[] memory sel = new bytes4[](13);
        sel[0] = SwapChaosHandler.shield.selector;
        sel[1] = SwapChaosHandler.forgedSwap.selector;
        sel[2] = SwapChaosHandler.forgedSwap.selector; // weighted: swaps are what we're testing
        sel[3] = SwapChaosHandler.forgedTransact.selector;
        sel[4] = SwapChaosHandler.donate.selector;
        sel[5] = SwapChaosHandler.ownerQueueRoute.selector;
        sel[6] = SwapChaosHandler.ownerApplyRoute.selector;
        sel[7] = SwapChaosHandler.removeRoute.selector;
        sel[8] = SwapChaosHandler.tryAddRoute.selector;
        sel[9] = SwapChaosHandler.guardianPause.selector;
        sel[10] = SwapChaosHandler.ownerHatch.selector;
        sel[11] = SwapChaosHandler.canaryTrigger.selector;
        sel[12] = SwapChaosHandler.warp.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: sel}));
        targetContract(address(handler));
    }

    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 60
    function invariant_swapsNeverBreakThePoolsOwnChecks() public view {
        assertFalse(
            handler.swapWhileClosed(),
            "swap went through while paused/hatched/expired/off-epoch/unlisted route"
        );
        assertFalse(handler.outputBelowMin(), "swap delivered less than minAmountOut");
        assertFalse(
            handler.accountingBroken(), "balances or accounted moved by more than the measured amounts"
        );
        assertFalse(handler.ticketReused(), "ticket used twice");
        assertFalse(handler.nullifierReused(), "nullifier spent twice");
    }

    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 60
    function invariant_routesOnlyChangeThroughTheirTimelock() public view {
        assertFalse(handler.escalated(), "a non-owner added a route, or an outsider removed one");
        assertFalse(handler.windowViolated(), "route applied outside [eta, eta + GRACE_PERIOD]");
        for (uint256 i; i < 3; ++i) {
            bytes32 id = keccak256(handler.routeBytes(i));
            assertEq(
                pool.routeAllowed(id), handler.ghostAllowed(id), "route allowlist differs from the model"
            );
        }
    }

    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 60
    function invariant_accountedBackedByBalance() public view {
        for (uint256 i; i < 2; ++i) {
            MockERC20 t = i == 0 ? a : b;
            (,,, uint112 acc) = pool.assets(address(t));
            assertLe(acc, t.balanceOf(address(pool)), "accounted exceeds the real balance");
        }
    }

    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 60
    function invariant_hatchFreezesSwapsToo() public view {
        assertFalse(handler.unTriggered(), "hatch trigger time changed");
        if (handler.ghostTriggeredAt() == 0) return;
        assertEq(pool.currentRoot(), handler.ghostRoot(), "tree changed after the hatch");
        assertEq(pool.nextLeafIndex(), handler.ghostLeaves(), "leaf inserted after the hatch");
    }

    /// Guards against a vacuous pass: a valid call through the handler must land a swap.
    function test_handlerLandsSwaps() public {
        SwapChaosHandler.SwapArgs memory x;
        x.aToB = true;
        x.amountIn = 5e18;
        x.rateBps = 10_000;
        x.minOut = 4e18;
        x.epochDice = x.ticketDice = x.nullifierDice = x.adapterDice = x.deadlineDice = x.minOutDice = 1;
        handler.forgedSwap(x);
        assertEq(handler.swaps(), 1);
        assertFalse(handler.accountingBroken());
    }
}
