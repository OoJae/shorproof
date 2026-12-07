// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {Test, console2} from "forge-std/Test.sol";
import {Pool} from "../src/Pool.sol";
import {BatchPool} from "../src/BatchPool.sol";
import {VerifierRegistry} from "../src/verifiers/VerifierRegistry.sol";
import {Canaries} from "../src/emergency/Canaries.sol";
import {BatchHatch} from "../src/emergency/BatchHatch.sol";
import {IPoolEmergency} from "../src/interfaces/IPoolEmergency.sol";
import {OrderVerifier} from "../src/verifiers/generated/OrderVerifier.sol";
import {BatchVerifier} from "../src/verifiers/generated/BatchVerifier.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {MockVerifier} from "./mocks/MockVerifier.sol";
import {RateAdapter} from "./BatchPool.t.sol";

/// A whole batch with REAL proofs (test/fixtures/batch, from make-batch-fixture.ts and
/// build-verifier.sh / prove.sh): four hidden orders, one priced settlement by the solver, and the
/// skipped order's cancel by its owner. Pins the Pool's public-input layout to the circuits.
contract BatchPoolRealTest is Test {
    BatchPool internal pool;
    MockERC20 internal a;
    MockERC20 internal b;
    RateAdapter internal adapter;
    string internal sc;
    bytes internal route;
    address internal relayer;
    address internal alice = makeAddr("alice");
    string[4] internal fixtures = ["order", "order-bob", "order-carol", "order-dave"];

    function setUp() public {
        sc = vm.readFile("test/fixtures/batch/scenario.json");
        vm.chainId(vm.parseJsonUint(sc, ".chainId"));
        route = vm.parseJsonBytes(sc, ".route");
        relayer = vm.parseJsonAddress(sc, ".relayer");
        uint256 epochStart = vm.parseJsonUint(sc, ".epoch") * 1 days;
        vm.warp(epochStart - 3 days);

        address poolAddr = vm.parseJsonAddress(sc, ".pool");
        deployCodeTo("MockERC20.sol:MockERC20", vm.parseJsonAddress(sc, ".tokenA"));
        deployCodeTo("MockERC20.sol:MockERC20", vm.parseJsonAddress(sc, ".tokenB"));
        a = MockERC20(vm.parseJsonAddress(sc, ".tokenA"));
        b = MockERC20(vm.parseJsonAddress(sc, ".tokenB"));
        adapter = new RateAdapter();

        bytes32[] memory ids = new bytes32[](5);
        address[] memory vs = new address[](5);
        (ids[0], vs[0]) = ("JOINSPLIT", address(new MockVerifier(false)));
        (ids[1], vs[1]) = ("SWAP", address(new MockVerifier(false)));
        (ids[2], vs[2]) = ("SWAP_ADAPTER", address(adapter));
        (ids[3], vs[3]) = ("ORDER", address(new OrderVerifier()));
        (ids[4], vs[4]) = ("BATCH", address(new BatchVerifier()));
        VerifierRegistry registry = new VerifierRegistry(poolAddr, ids, vs);
        Canaries canaries = new Canaries(IPoolEmergency(poolAddr));
        BatchHatch hatch = new BatchHatch(IPoolEmergency(poolAddr));
        deployCodeTo(
            "BatchPool.sol:BatchPool",
            abi.encode(registry, address(canaries), address(hatch), address(this)),
            poolAddr
        );
        pool = BatchPool(poolAddr);
        pool.setAsset(address(a), true, 1_000e18, 1_000e18, 1e18);
        pool.setAsset(address(b), true, 1_000e18, 1_000e18, 1e18);
        pool.queueRoute(route);
        vm.warp(block.timestamp + pool.LOOSEN_DELAY());
        pool.applyRoute(route);

        a.mint(alice, 1_000e18);
        b.mint(alice, 1_000e18);
        vm.startPrank(alice);
        a.approve(address(pool), type(uint256).max);
        b.approve(address(pool), type(uint256).max);
        for (uint256 i; i < 4; ++i) {
            string memory k = string.concat(".shields[", vm.toString(i), "]");
            pool.shield(
                vm.parseJsonAddress(sc, string.concat(k, ".token")),
                uint128(vm.parseJsonUint(sc, string.concat(k, ".amount"))),
                vm.parseJsonUint(sc, string.concat(k, ".partialNote")),
                ""
            );
        }
        vm.stopPrank();
        assertEq(pool.currentRoot(), vm.parseJsonUint(sc, ".rootAfterShields"), "root matches the SDK's tree");
        vm.warp(epochStart + 1 hours);
    }

    function _order(uint256 i) internal view returns (BatchPool.OrderTx memory o) {
        string memory k = string.concat(".orders[", vm.toString(i), "]");
        o.proof = vm.readFileBinary(string.concat("test/fixtures/", fixtures[i], "/proof"));
        o.root = vm.parseJsonUint(sc, string.concat(k, ".root"));
        uint256[] memory nfs = vm.parseJsonUintArray(sc, string.concat(k, ".nullifiers"));
        o.nullifiers = [nfs[0], nfs[1]];
        o.changeCommitment = vm.parseJsonUint(sc, string.concat(k, ".changeCommitment"));
        o.changeHint = vm.parseJsonUint(sc, string.concat(k, ".changeHint"));
        o.orderCommitment = vm.parseJsonUint(sc, string.concat(k, ".commitment"));
        o.orderHint = vm.parseJsonUint(sc, string.concat(k, ".hint"));
        o.tokenA = address(a);
        o.tokenB = address(b);
        o.route = route;
        o.epoch = uint32(vm.parseJsonUint(sc, ".epoch"));
        o.ticket = vm.parseJsonUint(sc, string.concat(k, ".ticket"));
        o.deadline = uint64(vm.parseJsonUint(sc, ".deadline"));
    }

    function _outputs(string memory key) internal view returns (uint256[16] memory out) {
        uint256[] memory xs = vm.parseJsonUintArray(sc, key);
        for (uint256 i; i < 16; ++i) {
            out[i] = xs[i];
        }
    }

    function _settlement(uint64 window) internal view returns (BatchPool.BatchTx memory t) {
        t.proof = vm.readFileBinary("test/fixtures/batch/proof");
        t.tokenA = address(a);
        t.tokenB = address(b);
        t.route = route;
        t.window = window;
        uint256[] memory filled = vm.parseJsonUintArray(sc, ".settle.filled");
        uint256[] memory fees = vm.parseJsonUintArray(sc, ".settle.fees");
        t.filled = [uint128(filled[0]), uint128(filled[1])];
        t.fees = [uint128(fees[0]), uint128(fees[1])];
        t.sellA = vm.parseJsonBool(sc, ".settle.sellA");
        t.delta = uint128(vm.parseJsonUint(sc, ".settle.delta"));
        t.ammOut = uint128(vm.parseJsonUint(sc, ".settle.ammOut"));
        t.outputs = _outputs(".settle.outputs");
        t.relayer = relayer;
        t.deadline = uint64(vm.parseJsonUint(sc, ".deadline"));
    }

    function _placeAll() internal returns (uint64 window, bytes32 key) {
        window = uint64(block.timestamp / pool.BATCH_WINDOW());
        for (uint256 i; i < 4; ++i) {
            uint256 g = gasleft();
            (bytes32 k, uint256 slot) = pool.placeOrder(_order(i));
            if (i == 0) console2.log("placeOrder gas", g - gasleft());
            assertEq(slot, i);
            key = k;
        }
    }

    function test_realProofs_placeSettleCancel() public {
        (uint64 window, bytes32 key) = _placeAll();
        assertEq(pool.nextLeafIndex(), 8, "4 shields + 4 change leaves");
        vm.warp((uint256(window) + 1) * pool.BATCH_WINDOW());

        BatchPool.BatchTx memory t = _settlement(window);
        uint256 g = gasleft();
        pool.settle(t);
        console2.log("settle gas (3 outputs)", g - gasleft());

        // A: 120 + 5 in, delta to the AMM, 1 A fee. B: 40 + 20 in, ammOut from the AMM, 2 B fees.
        assertEq(a.balanceOf(address(pool)), 125e18 - t.delta - 1e18);
        assertEq(b.balanceOf(address(pool)), 60e18 + t.ammOut - 2e18);
        assertEq(a.balanceOf(relayer), 1e18);
        assertEq(b.balanceOf(relayer), 2e18);
        assertEq(pool.nextLeafIndex(), 11, "alice's fill, bob's fill, carol's refund");
        (, uint16 open, bool settled) = pool.batches(key);
        assertTrue(settled);
        assertEq(open, 1 << 3, "dave's order is still open");

        // Dave takes his order back: a refund-only settlement he proves himself, no fee.
        BatchPool.BatchTx memory r;
        r.proof = vm.readFileBinary("test/fixtures/batch-refund/proof");
        r.tokenA = address(a);
        r.tokenB = address(b);
        r.route = route;
        r.window = window;
        r.outputs = _outputs(".refund.outputs");
        r.deadline = uint64(vm.parseJsonUint(sc, ".deadline"));
        pool.settle(r);
        (, open,) = pool.batches(key);
        assertEq(open, 0);
        assertEq(pool.nextLeafIndex(), 12);
    }

    function test_realProofs_tamperingFails() public {
        (uint64 window,) = _placeAll();
        vm.warp((uint256(window) + 1) * pool.BATCH_WINDOW());

        // A bigger output for alice.
        BatchPool.BatchTx memory t = _settlement(window);
        t.outputs[0] = t.outputs[0] - 1;
        vm.expectRevert();
        pool.settle(t);

        // Claiming carol's fee wasn't charged.
        t = _settlement(window);
        t.fees[1] -= 1e18;
        vm.expectRevert();
        pool.settle(t);

        // Settling to another relayer (the fee recipient is bound by ext_hash).
        t = _settlement(window);
        t.relayer = makeAddr("thief");
        vm.expectRevert();
        pool.settle(t);
    }

    function test_realProofs_orderCannotBeReplayedOrRetargeted() public {
        BatchPool.OrderTx memory o = _order(0);
        o.tokenB = address(0x7005); // another pair
        vm.expectRevert();
        pool.placeOrder(o);

        o = _order(0);
        o.orderHint += 1;
        vm.expectRevert(); // the generated verifier reverts (SumcheckFailed) rather than returning false
        pool.placeOrder(o);

        pool.placeOrder(_order(0));
        vm.expectRevert(Pool.NullifierAlreadySpent.selector);
        pool.placeOrder(_order(0));
    }
}
