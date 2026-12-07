// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {Test} from "forge-std/Test.sol";
import {DeployPoolV2} from "../script/DeployPoolV2.s.sol";
import {Pool} from "../src/Pool.sol";
import {IPoolBound} from "../src/interfaces/IPoolEmergency.sol";
import {UniV4SwapAdapter} from "../src/adapters/UniV4SwapAdapter.sol";
import {V4MiniQuoter} from "../src/periphery/V4MiniQuoter.sol";
import {MockERC20} from "./mocks/MockERC20.sol";
import {PoolKey} from "../src/interfaces/IUniswapV4.sol";

/// Runs script/DeployPoolV2.s.sol inside the test EVM (local only, never broadcast) with a
/// throwaway key and mock tokens at the testnet stock addresses, to check the CREATE-address
/// prediction, the wiring, the v4 liquidity and the two-step route allowlisting.
contract DeployPoolV2ScriptTest is Test {
    address[5] internal stocks = [
        0xC9f9c86933092BbbfFF3CCb4b105A4A94bf3Bd4E,
        0x71178BAc73cBeb415514eB542a8995b82669778d,
        0x5884aD2f920c162CFBbACc88C9C51AA75eC09E02,
        0x3b8262A63d25f0477c4DDE23F83cfe22Cb768C93,
        0x1FBE1a0e43594b3455993B5dE5Fd0A7A266298d0
    ];
    uint256 internal pk = uint256(keccak256("throwaway test key"));
    address internal g = makeAddr("testnet-guardian");
    DeployPoolV2 internal script;

    function setUp() public {
        vm.chainId(46630);
        vm.setEnv("TESTNET_DEPLOYER_PRIVATE_KEY", vm.toString(bytes32(pk)));
        vm.setEnv("TESTNET_GUARDIAN", vm.toString(g));
        for (uint256 i; i < stocks.length; ++i) {
            deployCodeTo("MockERC20.sol:MockERC20", stocks[i]);
            MockERC20(stocks[i]).mint(vm.addr(pk), 5e18);
        }
        script = new DeployPoolV2();
    }

    function test_scriptWiresPoolV2() public {
        DeployPoolV2.Deployed memory d = script.run();
        Pool pool = d.pool;
        assertEq(pool.owner(), vm.addr(pk));
        assertEq(pool.guardian(), g);
        assertEq(pool.registry().pool(), address(pool));
        assertEq(IPoolBound(pool.canaries()).pool(), address(pool));
        assertEq(IPoolBound(pool.hatch()).pool(), address(pool));
        assertEq(address(pool.registry().verifier("JOINSPLIT")), d.joinsplitVerifier);
        assertEq(address(pool.registry().verifier("SWAP")), d.swapVerifier);
        assertEq(address(pool.registry().verifier("SWAP_ADAPTER")), d.adapter);
        assertEq(UniV4SwapAdapter(d.adapter).pool(), address(pool));
        assertEq(address(UniV4SwapAdapter(d.adapter).manager()), d.manager);
        // The quoter prices the AMZN/AMD pool (1:1, 0.3% fee, ~2 shares deep).
        (uint256 q,) = V4MiniQuoter(d.quoter).quoteExactInputSingle(
            V4MiniQuoter.QuoteExactSingleParams(script.poolKeys()[0], true, 0.01e18, "")
        );
        assertApproxEqRel(q, 0.00995e18, 0.01e18);
        for (uint256 i; i < stocks.length; ++i) {
            (bool listed, bool on, uint128 cap,) = pool.assets(stocks[i]);
            assertTrue(listed && on);
            assertEq(cap, 1_000e18);
        }
        // Both v4 pools hold the deployer's liquidity: ~2 shares per side.
        PoolKeyView[2] memory keys = _keys();
        for (uint256 i; i < 2; ++i) {
            assertApproxEqAbs(MockERC20(keys[i].c0).balanceOf(d.manager), 2e18, 1e15);
            assertApproxEqAbs(MockERC20(keys[i].c1).balanceOf(d.manager), 2e18, 1e15);
        }
    }

    function test_routesQueuedThenApplied() public {
        DeployPoolV2.Deployed memory d = script.run();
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
        for (uint256 i; i < 2; ++i) assertTrue(d.pool.routeAllowed(keccak256(r[i])));
    }

    function test_scriptRefusesOtherChains() public {
        vm.chainId(4663); // mainnet
        vm.expectRevert(bytes("testnet (46630) only"));
        script.run();
    }

    struct PoolKeyView {
        address c0;
        address c1;
    }

    function _keys() internal view returns (PoolKeyView[2] memory k) {
        (address a0, address a1,,,) = _unpack(script.poolKeys()[0]);
        (address b0, address b1,,,) = _unpack(script.poolKeys()[1]);
        k[0] = PoolKeyView(a0, a1);
        k[1] = PoolKeyView(b0, b1);
    }

    function _unpack(PoolKey memory p) internal pure returns (address, address, uint24, int24, address) {
        return (p.currency0, p.currency1, p.fee, p.tickSpacing, p.hooks);
    }
}
