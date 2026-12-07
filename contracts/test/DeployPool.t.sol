// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {Test} from "forge-std/Test.sol";
import {DeployPool} from "../script/DeployPool.s.sol";
import {Pool} from "../src/Pool.sol";
import {IPoolBound} from "../src/interfaces/IPoolEmergency.sol";

/// Runs script/DeployPool.s.sol inside the test EVM (local only, never broadcast) with a throwaway
/// key, to check the CREATE-address prediction and the wiring the script produces.
contract DeployPoolScriptTest is Test {
    function test_scriptWiresPoolV1() public {
        uint256 pk = uint256(keccak256("throwaway test key"));
        address g = makeAddr("testnet-guardian");
        vm.chainId(46630);
        vm.setEnv("TESTNET_DEPLOYER_PRIVATE_KEY", vm.toString(bytes32(pk)));
        vm.setEnv("TESTNET_GUARDIAN", vm.toString(g));
        Pool pool = new DeployPool().run();

        assertEq(pool.owner(), vm.addr(pk));
        assertEq(pool.guardian(), g);
        assertEq(pool.registry().pool(), address(pool));
        assertEq(IPoolBound(pool.canaries()).pool(), address(pool));
        assertEq(IPoolBound(pool.hatch()).pool(), address(pool));
        assertTrue(address(pool.joinsplitVerifier()).code.length > 0);
        (bool listed, bool on, uint128 cap,) = pool.assets(0xC9f9c86933092BbbfFF3CCb4b105A4A94bf3Bd4E);
        assertTrue(listed && on);
        assertEq(cap, 1_000e18);
        (uint128 capacity, uint128 refill) = pool.outflowLimits(0xC9f9c86933092BbbfFF3CCb4b105A4A94bf3Bd4E);
        assertEq(capacity, 250e18);
        assertEq(refill, uint128(250e18) / 1 days);
    }

    function test_scriptRefusesOtherChains() public {
        vm.chainId(4663); // mainnet
        DeployPool s = new DeployPool();
        vm.expectRevert(bytes("testnet (46630) only"));
        s.run();
    }
}
