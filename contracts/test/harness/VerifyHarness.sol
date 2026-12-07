// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

/// Keyless on-chain check: executed as a contract-CREATION eth_call (nothing is broadcast).
/// The constructor deploys the two verifier libraries (CREATE nonces 1 and 2, so their
/// addresses are predictable and pre-linked into `verifierCode`), deploys the verifier
/// (nonce 3), calls verify(), and returns (callOk, returnData, gasUsed) as its "runtime code".
/// Lets us test the generated verifier against the real chain's EVM + BN254 precompiles
/// without a funded key.
contract VerifyHarness {
    constructor(bytes memory zkTranscriptLib, bytes memory relationsLib, bytes memory verifierCode, bytes memory callData) {
        address a = _create(zkTranscriptLib);
        address b = _create(relationsLib);
        address v = _create(verifierCode);
        require(a != address(0) && b != address(0) && v != address(0), "create failed");
        uint256 g = gasleft();
        (bool ok, bytes memory ret) = v.staticcall(callData);
        uint256 used = g - gasleft();
        bytes memory out = abi.encode(ok, ret, used, v.code.length);
        assembly {
            return(add(out, 32), mload(out))
        }
    }

    function _create(bytes memory code) private returns (address addr) {
        assembly {
            addr := create(0, add(code, 32), mload(code))
        }
    }
}
