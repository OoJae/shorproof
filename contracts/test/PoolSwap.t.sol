// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {Test, Vm, console2} from "forge-std/Test.sol";
import {Pool} from "../src/Pool.sol";
import {VerifierRegistry} from "../src/verifiers/VerifierRegistry.sol";
import {Canaries} from "../src/emergency/Canaries.sol";
import {Hatch} from "../src/emergency/Hatch.sol";
import {IPoolEmergency} from "../src/interfaces/IPoolEmergency.sol";
import {ISwapAdapter} from "../src/interfaces/ISwapAdapter.sol";
import {IPoolManagerV4, PoolKey} from "../src/interfaces/IUniswapV4.sol";
import {UniV4SwapAdapter} from "../src/adapters/UniV4SwapAdapter.sol";
import {V4MiniQuoter} from "../src/periphery/V4MiniQuoter.sol";
import {Poseidon2} from "../src/hash/Poseidon2.sol";
import {SwapVerifier} from "../src/verifiers/generated/SwapVerifier.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockVerifier} from "./mocks/MockVerifier.sol";

struct ModifyLiquidityParams {
    int24 tickLower;
    int24 tickUpper;
    int256 liquidityDelta;
    bytes32 salt;
}

interface IV4Init {
    function initialize(PoolKey memory key, uint160 sqrtPriceX96) external returns (int24);
}

interface IV4LiquidityRouter {
    function modifyLiquidity(PoolKey memory key, ModifyLiquidityParams memory params, bytes memory hookData)
        external
        payable
        returns (int256);
}

/// Sends back `outBps` of the input as output, and optionally pulls extra tokenIn from the pool.
contract BadAdapter is ISwapAdapter {
    uint256 public outBps;

    constructor(uint256 outBps_) {
        outBps = outBps_;
    }

    function swap(address, address tokenOut, uint256 amountIn, bytes calldata) external returns (uint256 out) {
        out = amountIn * outBps / 10_000;
        MockERC20(tokenOut).mint(msg.sender, out);
    }
}

/// Swap tests against the REAL Uniswap v4 PoolManager (v4-core v4.0.0, test/fixtures/v4) and the
/// real SwapVerifier with a real proof (test/fixtures/swap, from make-swap-fixture.ts +
/// build-verifier.sh). The scenario: shield 100 TOKEN_IN, swap 40 (+1 fee) into TOKEN_OUT, min 38.
abstract contract SwapBase is Test {
    bytes32 internal constant JOINSPLIT = "JOINSPLIT";
    bytes32 internal constant SWAP = "SWAP";
    bytes32 internal constant SWAP_ADAPTER = "SWAP_ADAPTER";
    uint128 internal constant CAP = 1_000e18;
    uint160 internal constant PRICE_1 = 79228162514264337593543950336; // 2^96: price 1.0

    Pool internal pool;
    VerifierRegistry internal registry;
    MockERC20 internal tIn;
    MockERC20 internal tOut;
    IPoolManagerV4 internal manager;
    address internal lpRouter;
    UniV4SwapAdapter internal adapter;
    address internal alice = makeAddr("alice");
    address internal guardian = makeAddr("guardian");
    string internal sc;
    bytes internal route;
    uint256 internal epochStart;

    /// Fixture directory under test/fixtures (the owner scenario by default).
    function _fixture() internal pure virtual returns (string memory) {
        return "swap";
    }

    function _deploy(address swapVerifier, address adapterOverride) internal {
        sc = vm.readFile(string.concat("test/fixtures/", _fixture(), "/scenario.json"));
        vm.chainId(vm.parseJsonUint(sc, ".chainId"));
        route = vm.parseJsonBytes(sc, ".route");
        address poolAddr = vm.parseJsonAddress(sc, ".pool");
        deployCodeTo("MockERC20.sol:MockERC20", vm.parseJsonAddress(sc, ".tokenIn"));
        deployCodeTo("MockERC20.sol:MockERC20", vm.parseJsonAddress(sc, ".tokenOut"));
        tIn = MockERC20(vm.parseJsonAddress(sc, ".tokenIn"));
        tOut = MockERC20(vm.parseJsonAddress(sc, ".tokenOut"));

        // Uniswap v4: a 1:1 TOKEN_IN/TOKEN_OUT pool, 0.3% fee, deep full-range liquidity.
        manager = IPoolManagerV4(deployCode("test/fixtures/v4/PoolManager.json", abi.encode(address(this))));
        lpRouter = deployCode("test/fixtures/v4/PoolModifyLiquidityTest.json", abi.encode(address(manager)));
        PoolKey memory key = abi.decode(route, (PoolKey));
        IV4Init(address(manager)).initialize(key, PRICE_1);
        tIn.mint(address(this), 1_000_000e18);
        tOut.mint(address(this), 1_000_000e18);
        tIn.approve(lpRouter, type(uint256).max);
        tOut.approve(lpRouter, type(uint256).max);
        IV4LiquidityRouter(lpRouter).modifyLiquidity(key, ModifyLiquidityParams(-887220, 887220, 1e23, 0), "");

        adapter = new UniV4SwapAdapter(poolAddr, manager);
        bytes32[] memory ids = new bytes32[](3);
        address[] memory vs = new address[](3);
        (ids[0], vs[0]) = (JOINSPLIT, address(new MockVerifier(false)));
        (ids[1], vs[1]) = (SWAP, swapVerifier);
        (ids[2], vs[2]) = (SWAP_ADAPTER, adapterOverride == address(0) ? address(adapter) : adapterOverride);
        registry = new VerifierRegistry(poolAddr, ids, vs);
        Canaries canaries = new Canaries(IPoolEmergency(poolAddr));
        Hatch hatch = new Hatch(IPoolEmergency(poolAddr));
        deployCodeTo("Pool.sol:Pool", abi.encode(registry, address(canaries), address(hatch), address(this)), poolAddr);
        pool = Pool(poolAddr);
        pool.setGuardian(guardian);
        pool.setAsset(address(tIn), true, CAP, CAP, 1e18);
        pool.setAsset(address(tOut), true, CAP, CAP, 1e18);

        // Allowlist the route (waits LOOSEN_DELAY), landing inside the scenario's epoch.
        epochStart = vm.parseJsonUint(sc, ".epoch") * 1 days;
        vm.warp(epochStart + 1 hours - pool.LOOSEN_DELAY());
        pool.queueRoute(route);
        vm.warp(epochStart + 1 hours);
        pool.applyRoute(route);

        tIn.mint(alice, 1_000e18);
        vm.prank(alice);
        tIn.approve(address(pool), type(uint256).max);
        vm.prank(alice);
        pool.shield(address(tIn), uint128(vm.parseJsonUint(sc, ".shieldAmount")), vm.parseJsonUint(sc, ".partialNote"), "");
    }

    function _swapTx() internal view returns (Pool.SwapTx memory s) {
        s.proof = vm.readFileBinary(string.concat("test/fixtures/", _fixture(), "/proof"));
        s.root = vm.parseJsonUint(sc, ".rootAfterShield");
        uint256[] memory nf = vm.parseJsonUintArray(sc, ".nullifiers");
        s.nullifiers = [nf[0], nf[1]];
        s.changeCommitment = vm.parseJsonUint(sc, ".changeCommitment");
        s.changeHint = vm.parseJsonUint(sc, ".changeHint");
        s.outPartial = vm.parseJsonUint(sc, ".outPartial");
        s.tokenIn = address(tIn);
        s.tokenOut = address(tOut);
        s.amountIn = uint128(vm.parseJsonUint(sc, ".amountIn"));
        s.minAmountOut = uint128(vm.parseJsonUint(sc, ".minAmountOut"));
        s.fee = uint128(vm.parseJsonUint(sc, ".fee"));
        s.route = route;
        s.epoch = uint32(vm.parseJsonUint(sc, ".epoch"));
        s.ticket = vm.parseJsonUint(sc, ".ticket");
        s.relayer = vm.parseJsonAddress(sc, ".relayer");
        s.deadline = uint64(vm.parseJsonUint(sc, ".deadline"));
    }
}

contract PoolSwapTest is SwapBase {
    function setUp() public {
        _deploy(address(new SwapVerifier()), address(0));
    }

    function test_routeAndExtHashMatchSdk() public view {
        assertEq(pool.currentRoot(), vm.parseJsonUint(sc, ".rootAfterShield"), "root after shield");
        assertEq(uint256(keccak256(route)) % Poseidon2.P, vm.parseJsonUint(sc, ".routeField"), "route field");
        Pool.SwapTx memory s = _swapTx();
        assertEq(pool.swapExtHash(s.relayer, s.deadline), vm.parseJsonUint(sc, ".extHash"), "ext hash");
    }

    function test_realProof_swapThroughUniswapV4() public {
        Pool.SwapTx memory s = _swapTx();
        uint256 g = gasleft();
        vm.prank(s.relayer);
        uint256 out = pool.swap(s);
        console2.log("swap gas (verify + v4 swap + 2 leaves + root):", g - gasleft());
        console2.log("amountOut:", out);

        assertGe(out, s.minAmountOut, "min out");
        assertLt(out, s.amountIn, "0.3% fee + price impact");
        assertEq(tIn.balanceOf(address(pool)), 59e18, "100 - 40 swapped - 1 fee");
        assertEq(tIn.balanceOf(s.relayer), 1e18, "relayer fee in tokenIn");
        assertEq(tOut.balanceOf(address(pool)), out, "output custody");
        assertEq(tIn.balanceOf(address(adapter)) + tOut.balanceOf(address(adapter)), 0, "adapter holds nothing");
        (,,, uint112 accIn) = pool.assets(address(tIn));
        (,,, uint112 accOut) = pool.assets(address(tOut));
        assertEq(accIn, 59e18);
        assertEq(accOut, out);
        assertTrue(pool.nullifierSpent(s.nullifiers[0]) && pool.nullifierSpent(s.nullifiers[1]));
        assertTrue(pool.ticketUsed(s.ticket));
        assertEq(pool.nextLeafIndex(), 3, "shield + change + output");
    }

    function test_swappedEventCarriesTheChangeHint() public {
        Pool.SwapTx memory s = _swapTx();
        vm.recordLogs();
        pool.swap(s);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool found;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(pool) || logs[i].topics[0] != Pool.Swapped.selector) continue;
            Pool.SwapRecord memory r = abi.decode(logs[i].data, (Pool.SwapRecord));
            assertEq(uint256(logs[i].topics[1]), 1, "first leaf: after the shield at 0");
            assertEq(r.nullifiers[0], s.nullifiers[0], "nullifier 0");
            assertEq(r.changeCommitment, s.changeCommitment, "change commitment");
            assertEq(r.changeHint, s.changeHint, "change hint");
            assertEq(r.fee, s.fee, "fee");
            assertEq(r.ticket, s.ticket, "ticket");
            found = true;
        }
        assertTrue(found, "Swapped emitted");
    }

    function test_tamperedChangeHintRejected() public {
        Pool.SwapTx memory s = _swapTx();
        s.changeHint += 1;
        vm.expectRevert();
        pool.swap(s);
    }

    function test_changeHintOutsideFieldRejected() public {
        Pool.SwapTx memory s = _swapTx();
        s.changeHint += Poseidon2.P; // the same value mod p must not pass as a second encoding
        vm.expectRevert(Pool.NotInField.selector);
        pool.swap(s);
    }

    function test_quoterMatchesTheRealSwap() public {
        V4MiniQuoter quoter = new V4MiniQuoter(manager);
        Pool.SwapTx memory s = _swapTx();
        PoolKey memory key = abi.decode(route, (PoolKey));
        (uint256 quoted,) = quoter.quoteExactInputSingle(V4MiniQuoter.QuoteExactSingleParams(key, true, s.amountIn, ""));
        uint256 out = pool.swap(s);
        assertEq(quoted, out, "quote == executed output");
        // The quote left no state behind: the same quote now reflects the moved price.
        (uint256 after_,) = quoter.quoteExactInputSingle(V4MiniQuoter.QuoteExactSingleParams(key, true, s.amountIn, ""));
        assertLt(after_, quoted);
    }

    function test_quoterRefusesHooksAndMissingPools() public {
        V4MiniQuoter quoter = new V4MiniQuoter(manager);
        PoolKey memory key = abi.decode(route, (PoolKey));
        PoolKey memory hooked = PoolKey(key.currency0, key.currency1, key.fee, key.tickSpacing, address(0xdead));
        vm.expectRevert(V4MiniQuoter.HooksNotAllowed.selector);
        quoter.quoteExactInputSingle(V4MiniQuoter.QuoteExactSingleParams(hooked, true, 1e18, ""));
        // A pool that doesn't exist: the PoolManager's own revert comes back, not a bogus quote.
        PoolKey memory missing = PoolKey(key.currency0, key.currency1, 500, 10, address(0));
        vm.expectRevert();
        quoter.quoteExactInputSingle(V4MiniQuoter.QuoteExactSingleParams(missing, true, 1e18, ""));
    }

    function test_replayRejected() public {
        Pool.SwapTx memory s = _swapTx();
        pool.swap(s);
        vm.expectRevert(Pool.NullifierAlreadySpent.selector);
        pool.swap(s);
    }

    function test_wrongEpochRejected() public {
        vm.warp(block.timestamp + 1 days);
        vm.expectRevert(Pool.WrongEpoch.selector);
        pool.swap(_swapTx());
    }

    function test_removedRouteRejected() public {
        vm.prank(guardian);
        pool.removeRoute(keccak256(route));
        vm.expectRevert(Pool.RouteNotAllowed.selector);
        pool.swap(_swapTx());
    }

    function test_tamperedMinOutRejected() public {
        Pool.SwapTx memory s = _swapTx();
        s.minAmountOut = 0;
        vm.expectRevert();
        pool.swap(s);
    }

    function test_tamperedAmountRejected() public {
        Pool.SwapTx memory s = _swapTx();
        s.amountIn += 1;
        vm.expectRevert();
        pool.swap(s);
    }

    function test_redirectedRelayerRejected() public {
        Pool.SwapTx memory s = _swapTx();
        s.relayer = makeAddr("frontrunner");
        vm.expectRevert();
        pool.swap(s);
    }

    function test_swappedOutputAssetRejected() public {
        Pool.SwapTx memory s = _swapTx();
        (s.tokenIn, s.tokenOut) = (s.tokenOut, s.tokenIn);
        vm.expectRevert();
        pool.swap(s);
    }

    function test_newRouteWaitsLoosenDelay() public {
        bytes memory r2 = abi.encode(PoolKey(address(tIn), address(tOut), 500, 10, address(0)));
        pool.queueRoute(r2);
        vm.expectRevert(Pool.TooEarly.selector);
        pool.applyRoute(r2);
    }

    function test_outputCapEnforced() public {
        pool.setAsset(address(tOut), true, 10e18, CAP, 1e18); // tightening applies at once
        vm.expectRevert(Pool.CapExceeded.selector);
        pool.swap(_swapTx());
    }

    function test_outputAssetClosedForDeposits() public {
        pool.setAsset(address(tOut), false, CAP, CAP, 1e18);
        vm.expectRevert(Pool.ShieldDisabled.selector);
        pool.swap(_swapTx());
    }

    function test_swapDrawsOutflowBucket() public {
        pool.setAsset(address(tIn), true, CAP, 10e18, 1e15);
        vm.expectRevert(Pool.RateLimited.selector);
        pool.swap(_swapTx());
    }

    function test_pausedRejected() public {
        vm.prank(guardian);
        pool.pause(1 days);
        vm.expectRevert(Pool.Paused.selector);
        pool.swap(_swapTx());
    }
}

/// The agent path with a real proof: a note under an agent policy (owner 0x1234, agent key
/// 0x7777, test keys) swapped within the policy (fixtures/swap-agent, ticket k = 2 of 5).
contract PoolSwapAgentTest is SwapBase {
    function _fixture() internal pure override returns (string memory) {
        return "swap-agent";
    }

    function setUp() public {
        _deploy(address(new SwapVerifier()), address(0));
    }

    function test_realProof_agentSwapWithinPolicy() public {
        assertEq(pool.currentRoot(), vm.parseJsonUint(sc, ".rootAfterShield"), "root after shield");
        assertTrue(vm.parseJsonUint(sc, ".notePolicy") != 0, "fixture is a policy note");
        Pool.SwapTx memory s = _swapTx();
        vm.prank(s.relayer);
        uint256 out = pool.swap(s);
        assertGe(out, s.minAmountOut, "min out");
        assertEq(tIn.balanceOf(address(pool)), 59e18, "100 - 40 swapped - 1 fee");
        assertEq(tOut.balanceOf(address(pool)), out, "output custody");
        assertTrue(pool.ticketUsed(s.ticket));
        assertEq(pool.nextLeafIndex(), 3, "shield + change + output");
    }

    function test_agentProofDoesNotVerifyWithOwnerTicket() public {
        Pool.SwapTx memory s = _swapTx();
        s.ticket = vm.parseJsonUint(vm.readFile("test/fixtures/swap/scenario.json"), ".ticket");
        vm.expectRevert();
        pool.swap(s);
    }
}

/// A forgeable (accept-all) verifier: what still holds when proofs can't be trusted.
contract PoolSwapForgedProofTest is SwapBase {
    function setUp() public {
        _deploy(address(new MockVerifier(true)), address(0));
    }

    function _forged(uint256 seed) internal view returns (Pool.SwapTx memory s) {
        s = _swapTx();
        s.proof = "";
        s.nullifiers = [uint256(keccak256(abi.encode(seed, 0))) % Poseidon2.P, uint256(keccak256(abi.encode(seed, 1))) % Poseidon2.P];
        s.minAmountOut = 0;
    }

    function test_ticketReuseRejected() public {
        pool.swap(_forged(1));
        vm.expectRevert(Pool.TicketUsed.selector);
        pool.swap(_forged(2)); // new nullifiers, same ticket
    }

    function test_hookedRouteRefusedByAdapter() public {
        bytes memory hooked = abi.encode(PoolKey(address(tIn), address(tOut), 3000, 60, address(0xdead)));
        pool.queueRoute(hooked);
        vm.warp(block.timestamp + pool.LOOSEN_DELAY());
        pool.applyRoute(hooked);
        Pool.SwapTx memory s = _forged(3);
        s.route = hooked;
        s.epoch = uint32(block.timestamp / 1 days);
        vm.expectRevert(UniV4SwapAdapter.HooksNotAllowed.selector);
        pool.swap(s);
    }

    function test_forgedSwapBoundedByOutflowBucket() public {
        // A forged proof can't move more tokenIn out than an unshield could.
        pool.setAsset(address(tIn), true, CAP, 30e18, 1e15);
        Pool.SwapTx memory s = _forged(4);
        vm.expectRevert(Pool.RateLimited.selector);
        pool.swap(s);
    }

    function test_adapterIsOnlyCallableByPool() public {
        vm.expectRevert(UniV4SwapAdapter.NotPool.selector);
        adapter.swap(address(tIn), address(tOut), 1, route);
    }
}

/// An adapter that under-delivers: the Pool's own balance check rejects it.
contract PoolSwapBadAdapterTest is SwapBase {
    function setUp() public {
        _deploy(address(new MockVerifier(true)), address(new BadAdapter(5_000)));
    }

    function test_underDeliveryRejected() public {
        Pool.SwapTx memory s = _swapTx();
        s.proof = "";
        // BadAdapter returns 50% of the input; the proof's minimum is 38/40.
        vm.expectRevert(Pool.InsufficientOutput.selector);
        pool.swap(s);
    }
}
