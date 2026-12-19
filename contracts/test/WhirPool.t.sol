// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {console2} from "forge-std/Test.sol";
import {Pool} from "../src/Pool.sol";
import {Canaries} from "../src/emergency/Canaries.sol";
import {V1Fixture} from "./helpers/V1Fixture.sol";
import {ChainGas} from "./helpers/ChainGas.sol";

interface IWhirPoolVerifierFactory {
    function deploy() external returns (address);
}

/// Pool.t.sol's private transfer, a partial unshield with a relayer fee, with a hash-based proof of the same
/// statement in place of the UltraHonk one (docs/spikes/CONSTRAINTS.md).
contract WhirPoolTest is V1Fixture, ChainGas {
    string internal json;

    function setUp() public {
        _deployRealFixture(Canaries(payable(address(0))));
        _shieldFixture();
        json = vm.readFile("test/fixtures/whir-circuit/joinsplit.json");
    }

    function _useHashProofs() internal {
        address factory = deployCode("WhirPoolVerifier.sol:WhirPoolVerifierFactory");
        registry.propose(JOINSPLIT, IWhirPoolVerifierFactory(factory).deploy());
        vm.warp(block.timestamp + registry.MIN_DELAY());
        registry.execute(JOINSPLIT);
    }

    function _hashTx() internal view returns (Pool.Transaction memory t) {
        t = _fixtureTx();
        t.proof = bytes.concat(vm.parseJsonBytes(json, ".narg"), vm.parseJsonBytes(json, ".hints"));
    }

    function _run(string memory name, Pool.Transaction memory t) internal {
        // A transaction starts with cold storage and accounts.
        address verifier = address(registry.verifier(JOINSPLIT));
        vm.cool(address(pool));
        vm.cool(address(registry));
        vm.cool(address(token));
        vm.cool(verifier);
        console2.log(name);
        _charge(address(pool), abi.encodeCall(pool.transact, (t)));
        assertEq(token.balanceOf(t.recipient), 7e18, "unshielded to recipient");
        assertEq(token.balanceOf(t.relayer), 3e18, "relayer fee");
        assertTrue(pool.nullifierSpent(t.nullifiers[0]) && pool.nullifierSpent(t.nullifiers[1]), "nullifiers");
        assertEq(pool.nextLeafIndex(), 3, "outputs");
    }

    /// For comparison, but low: Robinhood Chain charges over 1M gas more for this proof's elliptic-curve operations
    /// than forge does (docs/spikes/PHASE0.md), and its real transfers cost about 4.64M. The hash-based verifier uses
    /// no such precompiles.
    function test_gas_transfer_ultraHonk() public {
        _run("UltraHonk", _fixtureTx());
    }

    function test_gas_transfer_hashBased() public {
        _useHashProofs();
        _run("hash-based", _hashTx());
    }

    /// What Pool.t.sol checks with an UltraHonk proof: nobody can replay or redirect the transfer.
    function test_attacks_hashBased() public {
        _useHashProofs();
        Pool.Transaction memory t = _hashTx();
        address recipient = t.recipient;
        t.recipient = makeAddr("thief");
        _rejected(t, "recipient");
        t.recipient = recipient;
        t.publicOut += 1;
        _rejected(t, "amount");
        t.publicOut -= 1;
        t.nullifiers[0] ^= 1;
        _rejected(t, "nullifier");
        t.nullifiers[0] ^= 1;
        t.commitments[1] ^= 1;
        _rejected(t, "output");
        t.commitments[1] ^= 1;
        bytes memory proof = t.proof;
        t.proof = _fixtureTx().proof;
        _rejected(t, "an UltraHonk proof");
        t.proof = proof;
        pool.transact(t);
        vm.expectRevert(Pool.NullifierAlreadySpent.selector);
        pool.transact(t);
    }

    function _rejected(Pool.Transaction memory t, string memory what) internal {
        (bool ok,) = address(pool).call(abi.encodeCall(pool.transact, (t)));
        assertFalse(ok, what);
    }
}
