// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {IVerifier} from "../../src/interfaces/IVerifier.sol";

/// Stand-in verifier with a fixed answer. `true` models a broken/forgeable verifier (e.g. a leaked
/// BN254 trapdoor): any "proof" passes, so tests can insert notes that no deposit backs.
contract MockVerifier is IVerifier {
    bool public immutable result;

    constructor(bool result_) {
        result = result_;
    }

    function verify(bytes calldata, bytes32[] calldata) external view returns (bool) {
        return result;
    }
}
