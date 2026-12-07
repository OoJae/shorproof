// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {Script, console2} from "forge-std/Script.sol";
import {JoinsplitVerifier} from "../src/verifiers/generated/JoinsplitVerifier.sol";
import {StockCustodyProbe} from "../src/spikes/StockCustodyProbe.sol";

/// Phase 0 testnet deployment: the generated ZK verifier (forge auto-deploys and links
/// ZKTranscriptLib + RelationsLib) and the stock-custody probe. Refuses any chain but 46630.
contract DeployPhase0 is Script {
    uint256 constant ROBINHOOD_TESTNET = 46630;

    function run() external returns (JoinsplitVerifier verifier, StockCustodyProbe probe) {
        require(block.chainid == ROBINHOOD_TESTNET, "testnet (46630) only");
        uint256 pk = vm.envUint("TESTNET_DEPLOYER_PRIVATE_KEY");
        vm.startBroadcast(pk);
        verifier = new JoinsplitVerifier();
        probe = new StockCustodyProbe();
        vm.stopBroadcast();
        console2.log("JoinsplitVerifier:", address(verifier));
        console2.log("StockCustodyProbe:", address(probe));
    }
}
