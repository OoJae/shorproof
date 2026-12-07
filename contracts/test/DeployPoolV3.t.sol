// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {Test} from "forge-std/Test.sol";
import {DeployPoolV3} from "../script/DeployPoolV3.s.sol";
import {BatchPool} from "../src/BatchPool.sol";
import {Pool} from "../src/Pool.sol";
import {IPoolBound} from "../src/interfaces/IPoolEmergency.sol";
import {UniV4SwapAdapter} from "../src/adapters/UniV4SwapAdapter.sol";
import {VerifierRegistry} from "../src/verifiers/VerifierRegistry.sol";
import {MockERC20} from "./mocks/MockERC20.sol";

/// Runs script/DeployPoolV3.s.sol inside the test EVM (local only, never broadcast) with a
/// throwaway key, mock tokens at the testnet stock addresses, and a v4 PoolManager with
/// V4MiniQuoter placed at Pool v2's quoter address, to check the CREATE-address prediction, the
/// five registry slots, the adapter's round-trip fee, and the two-step route allowlisting.
contract DeployPoolV3ScriptTest is Test {
    address constant V2_QUOTER = 0x00ddD022f8D01A28359F932b65e3d7c1Cd540372;
    address[5] internal stocks = [
        0xC9f9c86933092BbbfFF3CCb4b105A4A94bf3Bd4E,
        0x71178BAc73cBeb415514eB542a8995b82669778d,
        0x5884aD2f920c162CFBbACc88C9C51AA75eC09E02,
        0x3b8262A63d25f0477c4DDE23F83cfe22Cb768C93,
        0x1FBE1a0e43594b3455993B5dE5Fd0A7A266298d0
    ];
    // The same key and guardian as DeployPoolV2.t.sol: vm.setEnv is process-wide and suites run in
    // parallel, so different values would race.
    uint256 internal pk = uint256(keccak256("throwaway test key"));
    address internal g = makeAddr("testnet-guardian");
    address internal manager;
    DeployPoolV3 internal script;

    function setUp() public {
        vm.chainId(46630);
        vm.setEnv("TESTNET_DEPLOYER_PRIVATE_KEY", vm.toString(bytes32(pk)));
        vm.setEnv("TESTNET_GUARDIAN", vm.toString(g));
        for (uint256 i; i < stocks.length; ++i) {
            deployCodeTo("MockERC20.sol:MockERC20", stocks[i]);
        }
        bytes memory init =
            abi.encodePacked(vm.getCode("test/fixtures/v4/PoolManager.json"), abi.encode(address(this)));
        address m;
        assembly ("memory-safe") {
            m := create(0, add(init, 0x20), mload(init))
        }
        require(m != address(0), "PoolManager create failed");
        manager = m;
        deployCodeTo("V4MiniQuoter.sol:V4MiniQuoter", abi.encode(manager), V2_QUOTER);
        script = new DeployPoolV3();
    }

    function test_scriptWiresPoolV3() public {
        DeployPoolV3.Deployed memory d = script.run();
        BatchPool pool = d.pool;
        assertEq(pool.owner(), vm.addr(pk));
        assertEq(pool.guardian(), g);
        assertEq(pool.BATCH_WINDOW(), 10 minutes);
        VerifierRegistry reg = pool.registry();
        assertEq(reg.pool(), address(pool));
        assertEq(IPoolBound(pool.canaries()).pool(), address(pool));
        assertEq(IPoolBound(pool.hatch()).pool(), address(pool));
        assertEq(pool.hatch(), d.hatch);
        assertEq(address(reg.verifier("JOINSPLIT")), d.joinsplitVerifier);
        assertEq(address(reg.verifier("SWAP")), d.swapVerifier);
        assertEq(address(reg.verifier("SWAP_ADAPTER")), d.adapter);
        assertEq(address(reg.verifier(pool.ORDER())), d.orderVerifier);
        assertEq(address(reg.verifier(pool.BATCH())), d.batchVerifier);
        // Five distinct contracts behind the five slots.
        address[5] memory v =
            [d.joinsplitVerifier, d.swapVerifier, d.orderVerifier, d.batchVerifier, d.adapter];
        for (uint256 i; i < 5; ++i) {
            assertGt(v[i].code.length, 0);
            for (uint256 j; j < i; ++j) {
                assertTrue(v[i] != v[j]);
            }
        }
        // The adapter is bound to this pool and Pool v2's PoolManager.
        assertEq(d.manager, manager);
        assertEq(d.quoter, V2_QUOTER);
        assertEq(UniV4SwapAdapter(d.adapter).pool(), address(pool));
        assertEq(address(UniV4SwapAdapter(d.adapter).manager()), manager);
        // 0.3% pools: a round trip costs 60 bps, under BatchPool's 200 bps ceiling.
        bytes[2] memory r = script.routes();
        for (uint256 i; i < 2; ++i) {
            assertEq(UniV4SwapAdapter(d.adapter).roundTripFeeBps(r[i]), 60);
        }
        assertLe(60, pool.MAX_ROUND_TRIP_BPS());
        for (uint256 i; i < stocks.length; ++i) {
            (bool listed, bool on, uint128 cap,) = pool.assets(stocks[i]);
            assertTrue(listed && on);
            assertEq(cap, 1_000e18);
        }
    }

    function test_routesQueuedThenApplied() public {
        DeployPoolV3.Deployed memory d = script.run();
        bytes[2] memory r = script.routes();
        for (uint256 i; i < 2; ++i) {
            assertFalse(d.pool.routeAllowed(keccak256(r[i])));
            assertEq(d.pool.routeEta(keccak256(r[i])), block.timestamp + d.pool.LOOSEN_DELAY());
        }
        vm.prank(vm.addr(pk));
        vm.expectRevert(Pool.TooEarly.selector);
        d.pool.applyRoute(r[0]);
        vm.warp(block.timestamp + d.pool.LOOSEN_DELAY());
        script.applyRoutes(d.pool);
        for (uint256 i; i < 2; ++i) {
            assertTrue(d.pool.routeAllowed(keccak256(r[i])));
        }
    }

    function test_scriptRefusesOtherChains() public {
        vm.chainId(4663); // mainnet
        vm.expectRevert(bytes("testnet (46630) only"));
        script.run();
    }

    function test_scriptNeedsPoolV2sUniswap() public {
        vm.etch(manager, "");
        vm.expectRevert(bytes("the v4 PoolManager is not deployed here"));
        script.run();
        vm.etch(V2_QUOTER, "");
        vm.expectRevert(bytes("Pool v2's quoter is not deployed here"));
        script.run();
    }
}
