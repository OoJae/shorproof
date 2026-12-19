// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {IVerifier} from "../../src/interfaces/IVerifier.sol";
import {WhirCircuitVerifier} from "../../src/spikes/WhirCircuitVerifier.sol";
import {WhirFixture} from "./WhirFixture.sol";

/// The spike verifier behind the pool's interface. In tests only: the spike must not guard a real pool.
contract WhirPoolVerifier is WhirCircuitVerifier, IVerifier {
    uint256 internal immutable NARG;

    constructor(
        uint256 narg,
        bytes32 session,
        Code[] memory codes,
        bytes memory table,
        uint256[4] memory diag,
        uint256 shape
    ) WhirCircuitVerifier(session, codes, table, diag, shape) {
        NARG = narg;
    }

    /// The messages' length is fixed by the parameters, so the proof is narg and hints back to back.
    function verify(bytes calldata proof, bytes32[] calldata publicInputs) external view returns (bool) {
        uint256[] calldata inputs;
        assembly {
            inputs.offset := publicInputs.offset
            inputs.length := publicInputs.length
        }
        _verify(inputs, proof[:NARG], proof[NARG:]);
        return true;
    }
}

/// Deploys it for the joinsplit fixture. WhirPool.t.sol creates this by name: importing the spike there would compile
/// the pool's own verifier with the spike's optimizer settings as well, and forge can't link two copies.
contract WhirPoolVerifierFactory is WhirFixture {
    function deploy() external returns (address) {
        string memory json = vm.readFile("test/fixtures/whir-circuit/joinsplit.json");
        Table memory t = _table("joinsplit");
        uint256 narg = vm.parseJsonBytes(json, ".narg").length;
        return address(
            new WhirPoolVerifier(
                narg, vm.parseJsonBytes32(json, ".session"), _codes(json), t.blob, t.diag, t.shape
            )
        );
    }
}
