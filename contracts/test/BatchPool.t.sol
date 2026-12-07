// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {Test} from "forge-std/Test.sol";
import {Pool} from "../src/Pool.sol";
import {BatchPool} from "../src/BatchPool.sol";
import {VerifierRegistry} from "../src/verifiers/VerifierRegistry.sol";
import {Canaries} from "../src/emergency/Canaries.sol";
import {Hatch} from "../src/emergency/Hatch.sol";
import {BatchHatch} from "../src/emergency/BatchHatch.sol";
import {IPoolEmergency} from "../src/interfaces/IPoolEmergency.sol";
import {IVerifier} from "../src/interfaces/IVerifier.sol";
import {IBatchAdapter} from "../src/interfaces/ISwapAdapter.sol";
import {Poseidon2} from "../src/hash/Poseidon2.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockVerifier} from "./mocks/MockVerifier.sol";

/// Accepts (or, switched off, rejects) every proof. Tests pin the exact public inputs the Pool
/// hands to the circuit with vm.expectCall.
contract SwitchVerifier is IVerifier {
    bool public result = true;

    function setResult(bool r) external {
        result = r;
    }

    function verify(bytes calldata, bytes32[] calldata) external view returns (bool) {
        return result;
    }
}

/// Mints `amountIn * rateBps / 1e4` of tokenOut back to the pool, plus `extraBps` on top. Reports
/// a 0.3% pool's round trip (60 bps).
contract RateAdapter is IBatchAdapter {
    uint256 public roundTrip = 60;

    function roundTripFeeBps(bytes calldata) external view returns (uint256) {
        return roundTrip;
    }

    function setRoundTrip(uint256 bps) external {
        roundTrip = bps;
    }

    uint256 public rateBps = 5_000; // 1 A = 0.5 B for A -> B; B -> A pays 2 A per B
    uint256 public extraBps;
    uint256 public feeBps; // the AMM's fee, taken from the output in both directions

    function set(uint256 rateBps_, uint256 extraBps_) external {
        rateBps = rateBps_;
        extraBps = extraBps_;
    }

    function setFee(uint256 bps) external {
        feeBps = bps;
    }

    function swap(address tokenIn, address tokenOut, uint256 amountIn, bytes calldata)
        external
        returns (uint256 out)
    {
        // Rate is quoted for the lower-address token: invert for the other direction.
        out = tokenIn < tokenOut ? amountIn * rateBps / 10_000 : amountIn * 10_000 / rateBps;
        out = out * (10_000 - feeBps) / 10_000;
        out += out * extraBps / 10_000;
        MockERC20(tokenOut).mint(msg.sender, out);
    }
}

/// Batch auctions with mock proofs: the Pool's own checks (timing, clearing, accounting, slots,
/// emergency rules) under any proof, plus the Hatch path for orders still in escrow.
contract BatchPoolTest is Test {
    uint256 internal constant P = Poseidon2.P;
    uint256 internal constant T_AUTH = 0x53500001;
    uint256 internal constant T_NPK = 0x53500003;
    uint256 internal constant T_PNOTE = 0x53500007;
    uint256 internal constant T_ORDER = 0x5350000d;

    BatchPool internal pool;
    BatchHatch internal hatch;
    SwitchVerifier internal orderV;
    SwitchVerifier internal batchV;
    RateAdapter internal adapter;
    MockERC20 internal a;
    MockERC20 internal b;
    bytes internal route;
    address internal guardian = makeAddr("guardian");
    address internal alice = makeAddr("alice");
    address internal relayer = makeAddr("relayer");
    uint256 internal nonce;

    function setUp() public {
        vm.warp(1_800_000_000);
        address poolAddr = address(0xBA7C);
        adapter = new RateAdapter();
        orderV = new SwitchVerifier();
        batchV = new SwitchVerifier();
        bytes32[] memory ids = new bytes32[](5);
        address[] memory vs = new address[](5);
        (ids[0], vs[0]) = ("JOINSPLIT", address(new MockVerifier(true)));
        (ids[1], vs[1]) = ("SWAP", address(new MockVerifier(true)));
        (ids[2], vs[2]) = ("SWAP_ADAPTER", address(adapter));
        (ids[3], vs[3]) = ("ORDER", address(orderV));
        (ids[4], vs[4]) = ("BATCH", address(batchV));
        VerifierRegistry registry = new VerifierRegistry(poolAddr, ids, vs);
        Canaries canaries = new Canaries(IPoolEmergency(poolAddr));
        hatch = new BatchHatch(IPoolEmergency(poolAddr));
        deployCodeTo(
            "BatchPool.sol:BatchPool",
            abi.encode(registry, address(canaries), address(hatch), address(this)),
            poolAddr
        );
        pool = BatchPool(poolAddr);
        pool.setGuardian(guardian);

        MockERC20 t0 = new MockERC20();
        MockERC20 t1 = new MockERC20();
        (a, b) = address(t0) < address(t1) ? (t0, t1) : (t1, t0);
        pool.setAsset(address(a), true, 1_000e18, 100e18, 1e15);
        pool.setAsset(address(b), true, 1_000e18, 100e18, 1e15);
        route = abi.encode("route", address(a), address(b), uint24(3000));
        pool.queueRoute(route);
        vm.warp(block.timestamp + pool.LOOSEN_DELAY());
        pool.applyRoute(route);
        for (uint256 i; i < 2; ++i) {
            MockERC20 t = i == 0 ? a : b;
            t.mint(alice, 1_000e18);
            vm.prank(alice);
            t.approve(address(pool), type(uint256).max);
            vm.prank(alice);
            pool.shield(address(t), 200e18, 100 + i, "");
        }
        // Start on a fresh window boundary so window arithmetic in tests is exact.
        uint256 w = pool.BATCH_WINDOW();
        vm.warp((block.timestamp / w + 1) * w);
    }

    // ------------------------------------------------------------------ helpers

    function _order(uint256 commitment) internal returns (BatchPool.OrderTx memory o) {
        ++nonce;
        o.root = pool.currentRoot();
        o.nullifiers = [uint256(keccak256(abi.encode("nf0", nonce))) % P, uint256(keccak256(abi.encode("nf1", nonce))) % P];
        o.changeCommitment = uint256(keccak256(abi.encode("change", nonce))) % P;
        o.changeHint = nonce;
        o.orderCommitment = commitment;
        o.orderHint = nonce * 7;
        o.tokenA = address(a);
        o.tokenB = address(b);
        o.route = route;
        o.epoch = uint32(block.timestamp / pool.EPOCH());
        o.ticket = uint256(keccak256(abi.encode("ticket", nonce))) % P;
        o.deadline = uint64(block.timestamp + 1 hours);
    }

    function _place() internal returns (bytes32 key, uint256 slot) {
        return pool.placeOrder(_order(uint256(keccak256(abi.encode("order", nonce + 1))) % P));
    }

    function _window() internal view returns (uint64) {
        return uint64(block.timestamp / pool.BATCH_WINDOW());
    }

    function _key(uint64 window) internal view returns (bytes32) {
        return pool.batchKey(address(a), address(b), keccak256(route), window);
    }

    /// Settlement shell for `window`: no fills, no outputs.
    function _batch(uint64 window) internal view returns (BatchPool.BatchTx memory t) {
        t.tokenA = address(a);
        t.tokenB = address(b);
        t.route = route;
        t.window = window;
        t.relayer = relayer;
        t.deadline = uint64(block.timestamp + 1 hours);
    }

    function _closeWindow(uint64 window) internal {
        vm.warp((uint256(window) + 1) * pool.BATCH_WINDOW());
    }

    /// The docs/BATCH.md example at 1 A = 0.5 B. Slots: 0 sells 100 A, 1 sells 50 A, 2 sells 30 B,
    /// 3 sells 20 B (limit out of reach: refunded, fee charged), 4 sells 7 A (skipped). Fees 1 each.
    /// 150 A vs 30 B leaves 90 A for the AMM, which returns 45 B: A sellers share 75 B, B sellers
    /// share 60 A.
    function _example(uint64 window) internal view returns (BatchPool.BatchTx memory t) {
        t = _batch(window);
        t.filled = [uint128(150e18), 30e18];
        t.fees = [uint128(2e18), 2e18];
        t.sellA = true;
        t.delta = 90e18;
        t.ammOut = 45e18;
        for (uint256 i; i < 4; ++i) {
            t.outputs[i] = 1000 + i;
        }
    }

    function _placeExample() internal returns (uint64 window) {
        window = _window();
        for (uint256 i; i < 5; ++i) {
            _place();
        }
    }

    // ------------------------------------------------------------------ orders

    function test_placeOrder_escrowsWithoutMovingTokens() public {
        uint256 balA = a.balanceOf(address(pool));
        (,,, uint112 accA) = pool.assets(address(a));
        uint256 leaves = pool.nextLeafIndex();
        BatchPool.OrderTx memory o = _order(12345);
        (bytes32 key, uint256 slot) = pool.placeOrder(o);

        assertEq(key, _key(_window()));
        assertEq(slot, 0);
        assertEq(pool.orderAt(key, 0), 12345);
        assertTrue(pool.orderOpen(key, 0));
        (uint8 count, uint16 open, bool settled) = pool.batches(key);
        assertEq(count, 1);
        assertEq(open, 1);
        assertFalse(settled);
        assertTrue(pool.nullifierSpent(o.nullifiers[0]) && pool.nullifierSpent(o.nullifiers[1]));
        assertTrue(pool.ticketUsed(o.ticket));
        assertEq(pool.nextLeafIndex(), leaves + 1, "only the change leaf");
        assertEq(a.balanceOf(address(pool)), balA, "nothing leaves the pool");
        (,,, uint112 accA2) = pool.assets(address(a));
        assertEq(accA2, accA, "escrow stays accounted");
    }

    function test_placeOrder_publicInputs() public {
        BatchPool.OrderTx memory o = _order(777);
        bytes32[] memory pi = new bytes32[](13);
        pi[0] = bytes32(o.root);
        pi[1] = bytes32(o.nullifiers[0]);
        pi[2] = bytes32(o.nullifiers[1]);
        pi[3] = bytes32(o.changeCommitment);
        pi[4] = bytes32(o.changeHint);
        pi[5] = bytes32(uint256(777));
        pi[6] = bytes32(o.orderHint);
        pi[7] = bytes32(uint256(uint160(address(a))));
        pi[8] = bytes32(uint256(uint160(address(b))));
        pi[9] = bytes32(uint256(keccak256(route)) % P);
        pi[10] = bytes32(uint256(o.epoch));
        pi[11] = bytes32(o.ticket);
        pi[12] = bytes32(pool.swapExtHash(address(0), o.deadline));
        vm.expectCall(address(orderV), abi.encodeCall(IVerifier.verify, (o.proof, pi)));
        pool.placeOrder(o);
    }

    function test_placeOrder_rejects() public {
        BatchPool.OrderTx memory o = _order(1);
        (o.tokenA, o.tokenB) = (o.tokenB, o.tokenA);
        vm.expectRevert(BatchPool.BadPair.selector);
        pool.placeOrder(o);

        o = _order(1);
        o.tokenB = o.tokenA;
        vm.expectRevert(BatchPool.BadPair.selector);
        pool.placeOrder(o);

        o = _order(1);
        o.route = "unknown";
        vm.expectRevert(Pool.RouteNotAllowed.selector);
        pool.placeOrder(o);

        o = _order(1);
        o.root = 42;
        vm.expectRevert(Pool.UnknownRoot.selector);
        pool.placeOrder(o);

        o = _order(1);
        o.epoch -= 1;
        vm.expectRevert(Pool.WrongEpoch.selector);
        pool.placeOrder(o);

        o = _order(1);
        o.deadline = uint64(block.timestamp - 1);
        vm.expectRevert(Pool.Expired.selector);
        pool.placeOrder(o);

        o = _order(0);
        vm.expectRevert(Pool.NotInField.selector);
        pool.placeOrder(o);

        o = _order(P);
        vm.expectRevert(Pool.NotInField.selector);
        pool.placeOrder(o);

        orderV.setResult(false);
        o = _order(1);
        vm.expectRevert(Pool.InvalidProof.selector);
        pool.placeOrder(o);
        orderV.setResult(true);

        o = _order(1);
        pool.placeOrder(o);
        BatchPool.OrderTx memory again = _order(2);
        again.nullifiers[1] = o.nullifiers[0];
        vm.expectRevert(Pool.NullifierAlreadySpent.selector);
        pool.placeOrder(again);
        again = _order(2);
        again.ticket = o.ticket;
        vm.expectRevert(Pool.TicketUsed.selector);
        pool.placeOrder(again);

        // Either token closed for deposits: the hidden side might need it as the output.
        pool.setAsset(address(b), false, 1_000e18, 100e18, 1e15);
        o = _order(3);
        vm.expectRevert(Pool.ShieldDisabled.selector);
        pool.placeOrder(o);
    }

    function test_placeOrder_closedWhilePausedOrHatched() public {
        vm.prank(guardian);
        pool.pause(1 days);
        BatchPool.OrderTx memory o = _order(1);
        vm.expectRevert(Pool.Paused.selector);
        pool.placeOrder(o);
        vm.warp(block.timestamp + 1 days);
        o = _order(1);
        pool.placeOrder(o);

        pool.scheduleHatch();
        vm.warp(block.timestamp + pool.HATCH_DELAY());
        pool.executeHatch();
        o = _order(2);
        vm.expectRevert(Pool.HatchActive.selector);
        pool.placeOrder(o);
    }

    function test_batchFull_thenNextWindow() public {
        uint64 w = _window();
        for (uint256 i; i < pool.BATCH_SLOTS(); ++i) {
            (, uint256 slot) = _place();
            assertEq(slot, i);
        }
        (, uint16 open,) = pool.batches(_key(w));
        assertEq(open, type(uint16).max);
        BatchPool.OrderTx memory o = _order(99);
        vm.expectRevert(BatchPool.BatchFull.selector);
        pool.placeOrder(o);

        vm.warp(block.timestamp + pool.BATCH_WINDOW());
        o = _order(99);
        o.root = pool.currentRoot();
        (bytes32 key, uint256 slot) = pool.placeOrder(o);
        assertEq(key, _key(w + 1));
        assertEq(slot, 0);
    }

    // ------------------------------------------------------------------ priced settlement

    function test_settle_example_accounting() public {
        uint64 w = _placeExample();
        _closeWindow(w);
        (,,, uint112 accA) = pool.assets(address(a));
        (,,, uint112 accB) = pool.assets(address(b));
        uint256 leaves = pool.nextLeafIndex();

        pool.settle(_example(w));

        // A: 90 to the AMM, 2 in fees. B: 45 from the AMM, 2 in fees.
        assertEq(a.balanceOf(address(pool)), 200e18 - 92e18);
        assertEq(b.balanceOf(address(pool)), 200e18 + 45e18 - 2e18);
        assertEq(a.balanceOf(relayer), 2e18);
        assertEq(b.balanceOf(relayer), 2e18);
        (,,, uint112 accA2) = pool.assets(address(a));
        (,,, uint112 accB2) = pool.assets(address(b));
        assertEq(accA2, accA - 92e18);
        assertEq(accB2, accB + 45e18 - 2e18);

        bytes32 key = _key(w);
        (, uint16 open, bool settled) = pool.batches(key);
        assertTrue(settled);
        assertEq(open, 1 << 4, "only the skipped slot stays open");
        assertEq(pool.nextLeafIndex(), leaves + 4);
    }

    function test_settle_publicInputs() public {
        uint64 w = _placeExample();
        bytes32 key = _key(w);
        // Slot 1 is cancelled before settlement: it must reach the proof as 0.
        BatchPool.BatchTx memory cancel = _batch(w);
        cancel.outputs[1] = 555;
        uint256[2] memory zero;
        vm.expectCall(address(batchV), abi.encodeCall(IVerifier.verify, ("", _batchPi(cancel, key, 0x1f, zero, zero))));
        pool.settle(cancel);
        _closeWindow(w);

        // Now 100 A vs 30 B at 1 A = 0.5 B: 40 A go to the AMM for 20 B. A sellers share
        // 30 + 20 = 50 B (0.5 B per A); B sellers share 100 - 40 = 60 A (2 A per B).
        BatchPool.BatchTx memory t = _example(w);
        t.filled = [uint128(100e18), 30e18];
        t.fees = [uint128(1e18), 2e18];
        t.delta = 40e18;
        t.ammOut = 20e18;
        t.outputs[1] = 0;
        bytes32[] memory pi = _batchPi(t, key, 0x1d, [uint256(50e18), 60e18], [uint256(100e18), 30e18]);
        assertEq(uint256(pi[12]), 0, "the cancelled slot");
        assertEq(uint256(pi[11]), pool.orderAt(key, 0));
        vm.expectCall(address(batchV), abi.encodeCall(IVerifier.verify, ("", pi)));
        pool.settle(t);
    }

    function test_settle_timing() public {
        uint64 w = _placeExample();
        BatchPool.BatchTx memory t = _example(w);
        vm.expectRevert(BatchPool.BatchOpen.selector);
        pool.settle(t);

        _closeWindow(w);
        vm.warp(block.timestamp + pool.SETTLE_PERIOD());
        t.deadline = uint64(block.timestamp + 1);
        vm.expectRevert(BatchPool.SettleClosed.selector);
        pool.settle(t);

        vm.warp(block.timestamp - 1);
        pool.settle(t);
        t = _example(w);
        t.outputs[0] = 0;
        t.outputs[1] = 0;
        t.outputs[2] = 0;
        t.outputs[3] = 0;
        vm.expectRevert(BatchPool.SettleClosed.selector);
        pool.settle(t); // one priced settlement per batch

        BatchPool.BatchTx memory u = _batch(w + 7);
        vm.expectRevert(BatchPool.UnknownBatch.selector);
        pool.settle(u);
    }

    function test_settle_oneSided() public {
        uint64 w = _window();
        _place();
        _place();
        _closeWindow(w);
        BatchPool.BatchTx memory t = _batch(w);
        t.filled = [uint128(0), 40e18];
        t.fees = [uint128(0), 1e18];
        t.sellA = false;
        t.delta = 39e18; // must be all of it
        t.ammOut = 80e18;
        t.outputs[0] = 1;
        vm.expectRevert(BatchPool.BadClearing.selector);
        pool.settle(t);

        t.delta = 40e18;
        // B sellers share the AMM's 80 A; the A side has no fills and is tested (for refunds)
        // against the inverse of B's price.
        bytes32[] memory pi = _batchPi(t, _key(w), 0x3, [uint256(40e18), 80e18], [uint256(80e18), 40e18]);
        vm.expectCall(address(batchV), abi.encodeCall(IVerifier.verify, ("", pi)));
        pool.settle(t);
    }

    function test_settle_clearingChecks() public {
        uint64 w = _placeExample();
        _closeWindow(w);

        BatchPool.BatchTx memory t = _example(w);
        t.delta = 0;
        t.ammOut = 0;
        vm.expectRevert(BatchPool.BadClearing.selector); // both sides filled: the AMM must anchor
        pool.settle(t);

        t = _example(w);
        t.delta = 151e18;
        vm.expectRevert(BatchPool.BadClearing.selector);
        pool.settle(t);

        t = _example(w);
        t.sellA = false; // the AMM side must be the heavy one: B can't absorb 150 A this way
        t.delta = 30e18;
        t.ammOut = 60e18;
        vm.expectRevert(BatchPool.PriceNotUniform.selector);
        pool.settle(t);

        t = _example(w);
        t.filled = [uint128(1 << 112), 30e18];
        vm.expectRevert(BatchPool.BadClearing.selector);
        pool.settle(t);

        // 1% off the AMM's price for one side.
        t = _example(w);
        t.delta = 89e18;
        t.ammOut = 44.5e18;
        vm.expectRevert(BatchPool.PriceNotUniform.selector);
        pool.settle(t);

        // Claims more than the AMM gives.
        t = _example(w);
        adapter.set(4_990, 0);
        vm.expectRevert(Pool.InsufficientOutput.selector);
        pool.settle(t);

        // The AMM gives 1% more than proven: too much would sit in the pool instead of with users.
        adapter.set(5_000, 100);
        vm.expectRevert(BatchPool.TooMuchSurplus.selector);
        pool.settle(t);

        // Within the surplus allowance: fine, and only the proven amount is accounted.
        adapter.set(5_000, 40);
        (,,, uint112 accB) = pool.assets(address(b));
        pool.settle(t);
        (,,, uint112 accB2) = pool.assets(address(b));
        assertEq(accB2, accB + 45e18 - 2e18);
        assertEq(b.balanceOf(address(pool)), 200e18 + 45e18 * 10_040 / 10_000 - 2e18);
    }

    function test_settle_priceTolerance() public {
        uint64 w = _placeExample();
        _closeWindow(w);
        // E = 30 * 90 - out * 60 with out = 45 * (1 + 9 bps): within 10 bps for both sides.
        BatchPool.BatchTx memory t = _example(w);
        t.ammOut = 45e18 + 45e18 * 9 / 10_000;
        adapter.set(5_000, 9);
        pool.settle(t);
    }

    /// 100 A vs 50 B on an AMM quoting 1 A = 0.5 B with a 0.3% fee: the batch's own ratio sits
    /// inside the AMM's spread (bid 0.4985, ask ~0.5015). Both sides beat the AMM by matching
    /// each other; a tiny residual (0.01 A) anchors the price.
    function test_settle_insideTheSpread() public {
        uint64 w = _window();
        _place();
        _place();
        _closeWindow(w);
        adapter.setFee(30);
        BatchPool.BatchTx memory t = _batch(w);
        t.filled = [uint128(100e18), 50e18];
        t.sellA = true;
        t.delta = 0.01e18;
        t.ammOut = 0.004985e18;
        t.outputs[0] = 1;
        t.outputs[1] = 2;

        adapter.setRoundTrip(0); // without the allowance, B sellers' price is "off" by ~0.3%
        vm.expectRevert(BatchPool.PriceNotUniform.selector);
        pool.settle(t);

        adapter.setRoundTrip(60);
        pool.settle(t);
    }

    /// In the example the exact residual is 90 A. Pushing more through the AMM tilts the price
    /// towards A sellers: allowed up to the round-trip fee against B sellers, not beyond.
    function test_settle_tiltIsBoundedByTheRoundTripFee() public {
        uint64 w = _placeExample();
        _closeWindow(w);
        BatchPool.BatchTx memory t = _example(w);
        t.delta = 92e18; // E = 30 * 92 - 46 * 58 = 92 > 92 * 30 * 0.7%
        t.ammOut = 46e18;
        vm.expectRevert(BatchPool.PriceNotUniform.selector);
        pool.settle(t);

        t.delta = 90.2e18; // E = 9.02 <= 90.2 * 30 * 0.7% = 18.9: B sellers ~0.33% worse than 1/q
        t.ammOut = 45.1e18;
        pool.settle(t);
    }

    function test_settle_rateLimited() public {
        uint64 w = _placeExample();
        _closeWindow(w);
        // Configured to zero, A's bucket holds only the exit floor: 200 / 48 ~ 4.2 A < 92 A.
        pool.setAsset(address(a), true, 1_000e18, 0, 0);
        vm.expectRevert(Pool.RateLimited.selector);
        pool.settle(_example(w));
    }

    function test_settle_capExceeded() public {
        uint64 w = _placeExample();
        _closeWindow(w);
        pool.setAsset(address(b), true, 240e18, 100e18, 1e15); // 200 - 2 + 45 > 240
        vm.expectRevert(Pool.CapExceeded.selector);
        pool.settle(_example(w));
    }

    function test_settle_routeRemovedStopsPricedOnly() public {
        uint64 w = _placeExample();
        _closeWindow(w);
        vm.prank(guardian);
        pool.removeRoute(keccak256(route));
        vm.expectRevert(Pool.RouteNotAllowed.selector);
        pool.settle(_example(w));

        BatchPool.BatchTx memory r = _batch(w);
        r.outputs[2] = 9;
        pool.settle(r);
        assertFalse(pool.orderOpen(_key(w), 2));
    }

    function test_settle_pausedOrHatched() public {
        uint64 w = _placeExample();
        _closeWindow(w);
        vm.prank(guardian);
        pool.pause(10 minutes);
        vm.expectRevert(Pool.Paused.selector);
        pool.settle(_example(w));
        BatchPool.BatchTx memory r = _batch(w);
        r.outputs[0] = 9;
        vm.expectRevert(Pool.Paused.selector);
        pool.settle(r);
    }

    function test_settle_zeroRelayerWithFees() public {
        uint64 w = _placeExample();
        _closeWindow(w);
        BatchPool.BatchTx memory t = _example(w);
        t.relayer = address(0);
        vm.expectRevert(Pool.ZeroRelayer.selector);
        pool.settle(t);
    }

    // ------------------------------------------------------------------ unpriced (refunds, cancels)

    function test_refund_anytimeWithoutFees() public {
        uint64 w = _placeExample();
        bytes32 key = _key(w);
        uint256 balA = a.balanceOf(address(pool));

        BatchPool.BatchTx memory r = _batch(w);
        r.outputs[3] = 42;
        r.relayer = address(0); // nothing to pay
        pool.settle(r); // window still open: a cancel
        assertFalse(pool.orderOpen(key, 3));
        assertTrue(pool.orderOpen(key, 2));
        (,, bool settled) = pool.batches(key);
        assertFalse(settled, "a cancel doesn't use up the priced settlement");
        assertEq(a.balanceOf(address(pool)), balA);

        r = _batch(w);
        r.fees = [uint128(1), 0];
        vm.expectRevert(BatchPool.NotRefundOnly.selector);
        pool.settle(r);
        r = _batch(w);
        r.delta = 1;
        vm.expectRevert(BatchPool.NotRefundOnly.selector);
        pool.settle(r);

        // After the solver settles (skipping slot 4), its owner takes it back.
        _closeWindow(w);
        BatchPool.BatchTx memory t = _example(w);
        t.outputs[3] = 0;
        t.filled = [uint128(150e18), 30e18];
        t.fees = [uint128(2e18), 1e18];
        pool.settle(t);
        assertTrue(pool.orderOpen(key, 4));
        r = _batch(w);
        r.outputs[4] = 43;
        pool.settle(r);
        (, uint16 open,) = pool.batches(key);
        assertEq(open, 0);
    }

    function test_refund_closedSlotCanNeverPayTwice() public {
        uint64 w = _placeExample();
        BatchPool.BatchTx memory r = _batch(w);
        r.outputs[0] = 42;
        pool.settle(r);
        // A forged proof (this verifier accepts anything) still can't reopen slot 0.
        vm.expectRevert(BatchPool.SlotClosed.selector);
        pool.settle(r);
        r.outputs[0] = 0;
        r.outputs[9] = 1; // a slot that never held an order
        vm.expectRevert(BatchPool.SlotClosed.selector);
        pool.settle(r);
    }

    function test_settle_rejectsNonFieldOutputs() public {
        uint64 w = _placeExample();
        BatchPool.BatchTx memory r = _batch(w);
        r.outputs[0] = P;
        vm.expectRevert(Pool.NotInField.selector);
        pool.settle(r);
    }

    // ------------------------------------------------------------------ hatch

    struct Opening {
        uint256 sk;
        uint256 rho;
        bool side;
        uint128 amountIn;
        uint128 minOut;
        uint128 fee;
    }

    function _commitmentOf(Opening memory op) internal pure returns (uint256) {
        uint256 npk = Poseidon2.hash2(T_NPK, Poseidon2.hash2(T_AUTH, op.sk));
        uint256[] memory x = new uint256[](6);
        x[0] = T_ORDER;
        x[1] = Poseidon2.hash4(T_PNOTE, npk, op.rho, 0);
        x[2] = op.side ? 1 : 0;
        x[3] = op.amountIn;
        x[4] = op.minOut;
        x[5] = op.fee;
        return Poseidon2.hash(x);
    }

    function _opening(Opening memory op, uint64 w, uint8 slot) internal view returns (BatchHatch.OrderOpening memory o) {
        o.sk = op.sk;
        o.rho = op.rho;
        o.tokenA = address(a);
        o.tokenB = address(b);
        o.routeId = keccak256(route);
        o.window = w;
        o.slot = slot;
        o.side = op.side;
        o.amountIn = op.amountIn;
        o.minOut = op.minOut;
        o.fee = op.fee;
    }

    function test_hatch_matchesCrossLanguageVector() public view {
        string memory v = vm.readFile("../vectors/shorproof-v1.json");
        Opening memory op = Opening({
            sk: vm.parseJsonUint(v, ".order.sk"),
            rho: vm.parseJsonUint(v, ".order.rho"),
            side: vm.parseJsonUint(v, ".order.side") == 1,
            amountIn: uint128(vm.parseJsonUint(v, ".order.amount_in")),
            minOut: uint128(vm.parseJsonUint(v, ".order.min_out")),
            fee: uint128(vm.parseJsonUint(v, ".order.fee"))
        });
        assertEq(_commitmentOf(op), vm.parseJsonUint(v, ".order.order"));
    }

    function test_hatch_paysOpenOrdersOnly() public {
        Opening memory mine = Opening({sk: 0x1234, rho: 0xabc, side: true, amountIn: 40e18, minOut: 38e18, fee: 1e18});
        Opening memory settledOne =
            Opening({sk: 0x5678, rho: 0xdef, side: false, amountIn: 10e18, minOut: 4e18, fee: 0});
        uint64 w = _window();
        pool.placeOrder(_order(_commitmentOf(mine)));
        pool.placeOrder(_order(_commitmentOf(settledOne)));
        BatchPool.BatchTx memory r = _batch(w);
        r.outputs[1] = 77; // slot 1 was refunded into a note before the hatch
        pool.settle(r);

        pool.scheduleHatch();
        vm.warp(block.timestamp + pool.HATCH_DELAY());
        pool.executeHatch();

        address to = makeAddr("to");
        bytes32 salt = "salt";
        BatchHatch.OrderOpening memory o = _opening(mine, w, 0);
        (uint256 id, address asset, uint256 value) = hatch.orderClaimOf(o);
        assertEq(asset, address(b));
        assertEq(value, 41e18);
        assertGt(id, P, "order ids never collide with nullifiers");
        hatch.commit(keccak256(abi.encode(mine.sk, id, to, salt)));

        BatchHatch.OrderOpening memory gone = _opening(settledOne, w, 1);
        vm.expectRevert(BatchHatch.NotAnOpenOrder.selector);
        hatch.orderClaimOf(gone);
        BatchHatch.OrderOpening memory lie = _opening(mine, w, 0);
        lie.amountIn = 400e18;
        vm.expectRevert(BatchHatch.NotAnOpenOrder.selector);
        hatch.orderClaimOf(lie);

        vm.warp(block.timestamp + hatch.COMMIT_WINDOW());
        // A commitment under another key (e.g. someone who saw the opening) doesn't count.
        vm.expectRevert(Hatch.NoCommit.selector);
        hatch.revealOrder(o, makeAddr("thief"), salt);
        assertEq(hatch.revealOrder(o, to, salt), id);

        vm.warp(block.timestamp + hatch.REVEAL_WINDOW());
        assertEq(hatch.withdraw(id), 41e18);
        assertEq(b.balanceOf(to), 41e18);
    }

    // ------------------------------------------------------------------ utils

    /// The BATCH circuit's public inputs for `t`: closed slots (not in `open`) go in as 0.
    function _batchPi(
        BatchPool.BatchTx memory t,
        bytes32 key,
        uint16 open,
        uint256[2] memory num,
        uint256[2] memory den
    ) internal view returns (bytes32[] memory pi) {
        pi = new bytes32[](43);
        pi[0] = bytes32(uint256(uint160(t.tokenA)));
        pi[1] = bytes32(uint256(uint160(t.tokenB)));
        pi[2] = bytes32(uint256(t.filled[0]));
        pi[3] = bytes32(uint256(t.filled[1]));
        pi[4] = bytes32(uint256(t.fees[0]));
        pi[5] = bytes32(uint256(t.fees[1]));
        pi[6] = bytes32(num[0]);
        pi[7] = bytes32(num[1]);
        pi[8] = bytes32(den[0]);
        pi[9] = bytes32(den[1]);
        pi[10] = bytes32(pool.swapExtHash(t.relayer, t.deadline));
        for (uint256 i; i < 16; ++i) {
            pi[11 + i] = open & (1 << i) != 0 ? bytes32(pool.orderAt(key, i)) : bytes32(0);
            pi[27 + i] = bytes32(t.outputs[i]);
        }
    }
}
