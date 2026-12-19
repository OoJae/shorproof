// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {Test, console2} from "forge-std/Test.sol";

/// What a call would cost as a transaction on Robinhood Chain.
abstract contract ChainGas is Test {
    /// Call `to` with `data` and return what a transaction would pay on Robinhood Chain: 21,000 plus the larger of (16
    /// gas per nonzero and 4 per zero calldata byte + execution) and the EIP-7623 floor (40 and 10), as measured in
    /// docs/spikes/HASH_VERIFIER.md.
    function _charge(address to, bytes memory data) internal returns (uint256) {
        uint256 tokens;
        for (uint256 i; i < data.length; ++i) {
            tokens += data[i] == 0 ? 1 : 4;
        }
        // Baseline: the same call to a contract that returns at once.
        address noop = address(uint160(uint256(keccak256("noop"))));
        vm.etch(noop, hex"00");
        (bool ok,) = noop.call(data);
        uint256 g = gasleft();
        (ok,) = noop.call(data);
        uint256 base = g - gasleft();
        g = gasleft();
        (ok,) = to.call(data);
        uint256 exec = g - gasleft() - base;
        assertTrue(ok, "reverted");
        uint256 standard = 21_000 + 4 * tokens + exec;
        uint256 floor = 21_000 + 10 * tokens;
        console2.log("  execution gas", exec);
        console2.log(
            "  tx gas: standard / floor / charged", standard, floor, standard > floor ? standard : floor
        );
        return standard > floor ? standard : floor;
    }
}
