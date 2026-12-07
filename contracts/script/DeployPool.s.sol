// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {Script, console2} from "forge-std/Script.sol";
import {Pool} from "../src/Pool.sol";
import {IVerifier} from "../src/interfaces/IVerifier.sol";
import {JoinsplitVerifier} from "../src/verifiers/generated/JoinsplitVerifier.sol";

/// Testnet (46630) only: joinsplit verifier (+ auto-linked libraries) and the Pool, with the
/// faucet's test Stock tokens listed under a 1,000-share cap each. The deployer is the owner.
contract DeployPool is Script {
    uint256 constant ROBINHOOD_TESTNET = 46630;
    uint128 constant CAP = 1_000e18;

    function run() external returns (Pool pool) {
        require(block.chainid == ROBINHOOD_TESTNET, "testnet (46630) only");
        uint256 pk = vm.envUint("TESTNET_DEPLOYER_PRIVATE_KEY");
        address[5] memory stocks = [
            0xC9f9c86933092BbbfFF3CCb4b105A4A94bf3Bd4E, // TSLA
            0x71178BAc73cBeb415514eB542a8995b82669778d, // AMD
            0x5884aD2f920c162CFBbACc88C9C51AA75eC09E02, // AMZN
            0x3b8262A63d25f0477c4DDE23F83cfe22Cb768C93, // NFLX
            0x1FBE1a0e43594b3455993B5dE5Fd0A7A266298d0 // PLTR
        ];
        vm.startBroadcast(pk);
        JoinsplitVerifier verifier = new JoinsplitVerifier();
        pool = new Pool(IVerifier(address(verifier)), vm.addr(pk));
        for (uint256 i; i < stocks.length; ++i) pool.setAsset(stocks[i], true, CAP);
        vm.stopBroadcast();
        console2.log("JoinsplitVerifier:", address(verifier));
        console2.log("Pool:", address(pool));
    }
}
