// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {Script} from "forge-std/Script.sol";

/// Retired: this deployed Pool v1 on testnet (46630). Its source is in git at commit 84b938e and
/// its broadcast log in contracts/broadcast/DeployPool.s.sol/. src/Pool.sol is now Pool v2, which
/// needs SWAP and SWAP_ADAPTER in the registry at genesis (otherwise enabling swaps would wait
/// the 14-day verifier timelock). Use DeployPoolV2.s.sol.
contract DeployPool is Script {
    function run() external pure {
        revert("retired (Pool v1): use script/DeployPoolV2.s.sol");
    }
}
