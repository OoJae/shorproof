// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {WhirOpening} from "../../src/spikes/WhirSpikeVerifier.sol";
import {ChainGas} from "./ChainGas.sol";

/// Parameters and circuit tables of the hash-based proof spike.
abstract contract WhirFixture is ChainGas {
    function _codes(string memory json) internal view returns (WhirOpening.Code[] memory codes) {
        uint256 n;
        while (vm.keyExistsJson(json, string.concat(".codes[", vm.toString(n), "]"))) ++n;
        codes = new WhirOpening.Code[](n);
        for (uint256 i; i < n; ++i) {
            string memory at = string.concat(".codes[", vm.toString(i), "].");
            codes[i] = WhirOpening.Code({
                logDomain: uint8(vm.parseJsonUint(json, string.concat(at, "logDomain"))),
                logMessage: uint8(vm.parseJsonUint(json, string.concat(at, "logMessage"))),
                fold: uint8(vm.parseJsonUint(json, string.concat(at, "fold"))),
                queries: uint16(vm.parseJsonUint(json, string.concat(at, "queries"))),
                ood: uint8(vm.parseJsonUint(json, string.concat(at, "ood"))),
                sumcheckPow: uint64(vm.parseJsonUint(json, string.concat(at, "sumcheckPow"))),
                queryPow: uint64(vm.parseJsonUint(json, string.concat(at, "queryPow")))
            });
        }
    }

    struct Table {
        bytes blob;
        uint256[4] diag;
        uint256 shape;
    }

    function _table(string memory circuit) internal view returns (Table memory t) {
        string memory json = vm.readFile(string.concat("test/fixtures/whir-constraints/", circuit, ".json"));
        uint256[] memory d = vm.parseJsonUintArray(json, ".diag");
        uint256[] memory fields = vm.parseJsonUintArray(json, ".shape");
        for (uint256 i; i < fields.length; ++i) {
            t.shape |= fields[i] << (16 * i);
        }
        t.blob = vm.parseJsonBytes(json, ".table");
        t.diag = [d[0], d[1], d[2], d[3]];
    }
}
