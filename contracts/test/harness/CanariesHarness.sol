// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {Canaries} from "../../src/emergency/Canaries.sol";
import {IPoolEmergency} from "../../src/interfaces/IPoolEmergency.sol";

/// Canaries with a FAKE SRS ([tau]_2 for a tau the test knows) and a fake secp256k1 canary
/// address (vm.addr(k) for a k the test knows), so the success paths can be exercised.
/// The checks themselves (pairing, ecrecover trick) are the production code, unchanged.
contract CanariesHarness is Canaries {
    uint256[4] internal fakeTauG2;
    address internal fakeCanaryAddr;

    constructor(IPoolEmergency pool_, uint256[4] memory tauG2, address canaryAddr) Canaries(pool_) {
        fakeTauG2 = tauG2;
        fakeCanaryAddr = canaryAddr;
    }

    function _srsTauG2() internal view override returns (uint256[4] memory) {
        return fakeTauG2;
    }

    function _canaryAddr() internal view override returns (address) {
        return fakeCanaryAddr;
    }
}
