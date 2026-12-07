// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {Script, console2} from "forge-std/Script.sol";
import {Pool} from "../src/Pool.sol";
import {VerifierRegistry} from "../src/verifiers/VerifierRegistry.sol";
import {Canaries} from "../src/emergency/Canaries.sol";
import {Hatch} from "../src/emergency/Hatch.sol";
import {IPoolEmergency} from "../src/interfaces/IPoolEmergency.sol";
import {JoinsplitVerifier} from "../src/verifiers/generated/JoinsplitVerifier.sol";

/// Testnet (46630) only: Pool v1 with its emergency layer, wired by CREATE-address prediction.
///   JoinsplitVerifier (+ auto-linked libraries) -> VerifierRegistry -> Canaries -> Hatch -> Pool
/// Registry, Canaries and Hatch are bound to the pool's predicted address, and Pool's constructor
/// checks all three back-references (BadWiring otherwise). The faucet's test Stock tokens are listed
/// with a 1,000-share cap and an outflow bucket of 250 shares refilling 250 shares/day.
/// The deployer is the owner; the guardian is TESTNET_GUARDIAN (defaults to the deployer).
/// UNAUDITED. Review before running; this repo never runs it with --broadcast on its own.
contract DeployPool is Script {
    uint256 constant ROBINHOOD_TESTNET = 46630;
    uint128 constant CAP = 1_000e18;
    uint128 constant OUTFLOW_CAPACITY = 250e18;
    uint128 constant OUTFLOW_REFILL_PER_SEC = uint128(250e18) / 1 days;

    function run() external returns (Pool pool) {
        require(block.chainid == ROBINHOOD_TESTNET, "testnet (46630) only");
        uint256 pk = vm.envUint("TESTNET_DEPLOYER_PRIVATE_KEY");
        address deployer = vm.addr(pk);
        address guardian = vm.envOr("TESTNET_GUARDIAN", deployer);
        address[5] memory stocks = [
            0xC9f9c86933092BbbfFF3CCb4b105A4A94bf3Bd4E, // TSLA
            0x71178BAc73cBeb415514eB542a8995b82669778d, // AMD
            0x5884aD2f920c162CFBbACc88C9C51AA75eC09E02, // AMZN
            0x3b8262A63d25f0477c4DDE23F83cfe22Cb768C93, // NFLX
            0x1FBE1a0e43594b3455993B5dE5Fd0A7A266298d0 // PLTR
        ];

        vm.startBroadcast(pk);
        JoinsplitVerifier verifier = new JoinsplitVerifier();

        // The next four CREATEs are back to back, so the pool lands at nonce + 3.
        address predicted = vm.computeCreateAddress(deployer, vm.getNonce(deployer) + 3);
        bytes32[] memory ids = new bytes32[](1);
        address[] memory verifiers = new address[](1);
        ids[0] = "JOINSPLIT";
        verifiers[0] = address(verifier);
        VerifierRegistry registry = new VerifierRegistry(predicted, ids, verifiers);
        Canaries canaries = new Canaries(IPoolEmergency(predicted));
        Hatch hatch = new Hatch(IPoolEmergency(predicted));
        pool = new Pool(registry, address(canaries), address(hatch), deployer);
        require(address(pool) == predicted, "pool address prediction failed");

        pool.setGuardian(guardian);
        for (uint256 i; i < stocks.length; ++i) {
            pool.setAsset(stocks[i], true, CAP, OUTFLOW_CAPACITY, OUTFLOW_REFILL_PER_SEC);
        }
        vm.stopBroadcast();

        console2.log("JoinsplitVerifier:", address(verifier));
        console2.log("VerifierRegistry:", address(registry));
        console2.log("Canaries:", address(canaries));
        console2.log("Hatch:", address(hatch));
        console2.log("Pool:", address(pool));
        console2.log("Guardian:", guardian);
    }
}
