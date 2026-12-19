// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {Test, console2} from "forge-std/Test.sol";
import {WhirConstraintForms} from "../src/spikes/WhirConstraintForms.sol";

/// Spike: the circuits' fixed part, evaluated on-chain (docs/spikes/CONSTRAINTS.md). The expected values come from
/// rust/whir-spike/constraints/model.py, which checks them against the dense definition.
contract WhirConstraintFormsTest is Test {
    struct Case {
        uint256[] point;
        uint256[] rho;
        uint256 gamma;
        uint256 beta;
        uint256 phi;
        uint256 constants;
    }

    function _deploy(string memory json) internal returns (WhirConstraintForms) {
        uint256[] memory d = vm.parseJsonUintArray(json, ".diag");
        uint256[] memory fields = vm.parseJsonUintArray(json, ".shape");
        uint256 shape;
        for (uint256 i; i < fields.length; ++i) {
            shape |= fields[i] << (16 * i);
        }
        return new WhirConstraintForms(vm.parseJsonBytes(json, ".table"), [d[0], d[1], d[2], d[3]], shape);
    }

    function _check(string memory name) internal {
        string memory json = vm.readFile(string.concat("test/fixtures/whir-constraints/", name, ".json"));
        WhirConstraintForms f = _deploy(json);
        Case memory c = Case(
            vm.parseJsonUintArray(json, ".point"),
            vm.parseJsonUintArray(json, ".rho"),
            vm.parseJsonUint(json, ".gamma"),
            vm.parseJsonUint(json, ".beta"),
            vm.parseJsonUint(json, ".phi"),
            vm.parseJsonUint(json, ".constants")
        );
        uint256 gasBefore = gasleft();
        (uint256 phi, uint256 constants) = f.at(c.point, c.gamma, c.beta, c.rho);
        console2.log(name, "gas", gasBefore - gasleft());
        assertEq(phi, c.phi, "phi");
        assertEq(constants, c.constants, "constants");
        // Every input matters.
        for (uint256 i; i < c.rho.length; ++i) {
            c.rho[i] ^= 1;
            (phi,) = f.at(c.point, c.gamma, c.beta, c.rho);
            assertTrue(phi != c.phi, "rho");
            c.rho[i] ^= 1;
        }
        for (uint256 i; i < c.point.length; ++i) {
            c.point[i] ^= 1;
            (phi,) = f.at(c.point, c.gamma, c.beta, c.rho);
            assertTrue(phi != c.phi, "point");
            c.point[i] ^= 1;
        }
    }

    function test_joinsplit() public {
        _check("joinsplit");
    }

    function test_swap() public {
        _check("swap");
    }

    function test_order() public {
        _check("order");
    }

    function test_batch() public {
        _check("batch");
    }
}
