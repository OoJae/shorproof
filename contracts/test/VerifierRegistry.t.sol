// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {Pool} from "../src/Pool.sol";
import {Canaries} from "../src/emergency/Canaries.sol";
import {Hatch} from "../src/emergency/Hatch.sol";
import {VerifierRegistry} from "../src/verifiers/VerifierRegistry.sol";
import {IPoolEmergency} from "../src/interfaces/IPoolEmergency.sol";
import {MockVerifier} from "./mocks/MockVerifier.sol";
import {V1Fixture} from "./helpers/V1Fixture.sol";

contract VerifierRegistryTest is V1Fixture {
    bytes32 constant SWAP = "SWAP";
    MockVerifier next;

    function setUp() public {
        vm.warp(1_700_000_000);
        _deployMockSystem(address(0xB001), Canaries(payable(address(0))));
        next = new MockVerifier(false);
    }

    function test_genesis() public {
        assertEq(registry.pool(), address(pool));
        assertTrue(registry.verifierOf(JOINSPLIT) != address(0));
        vm.expectRevert(abi.encodeWithSelector(VerifierRegistry.NoVerifier.selector, SWAP));
        registry.verifier(SWAP);
    }

    function test_executeOnlyAfterFullDelay() public {
        address before = registry.verifierOf(JOINSPLIT);
        registry.propose(JOINSPLIT, address(next));
        (address v, uint64 eta) = registry.proposals(JOINSPLIT);
        assertEq(v, address(next));
        assertEq(eta, block.timestamp + 14 days);

        vm.warp(eta - 1);
        vm.expectRevert(VerifierRegistry.TooEarly.selector);
        registry.execute(JOINSPLIT);
        assertEq(registry.verifierOf(JOINSPLIT), before);

        vm.warp(eta);
        registry.execute(JOINSPLIT);
        assertEq(registry.verifierOf(JOINSPLIT), address(next));
        (, eta) = registry.proposals(JOINSPLIT);
        assertEq(eta, 0);
    }

    function test_fuzz_timelockCannotBeBypassed(uint256 dt) public {
        dt = bound(dt, 0, registry.MIN_DELAY() - 1);
        registry.propose(JOINSPLIT, address(next));
        vm.warp(block.timestamp + dt);
        vm.expectRevert(VerifierRegistry.TooEarly.selector);
        registry.execute(JOINSPLIT);
    }

    function test_timelockCannotBeShortenedByReproposing() public {
        registry.propose(JOINSPLIT, address(next));
        uint256 t0 = block.timestamp;
        vm.warp(t0 + 13 days);
        vm.expectRevert(VerifierRegistry.ProposalPending.selector);
        registry.propose(JOINSPLIT, address(next));
        registry.cancel(JOINSPLIT);
        registry.propose(JOINSPLIT, address(next)); // a fresh proposal: a fresh 14 days
        vm.warp(t0 + 14 days);
        vm.expectRevert(VerifierRegistry.TooEarly.selector);
        registry.execute(JOINSPLIT);
        vm.warp(t0 + 27 days);
        registry.execute(JOINSPLIT);
    }

    function test_newSlotAlsoTimelocked() public {
        registry.propose(SWAP, address(next));
        vm.expectRevert(abi.encodeWithSelector(VerifierRegistry.NoVerifier.selector, SWAP));
        registry.verifier(SWAP);
        vm.warp(block.timestamp + 14 days);
        registry.execute(SWAP);
        assertEq(address(registry.verifier(SWAP)), address(next));
    }

    function test_onlyOwnerProposesAndExecutes() public {
        vm.prank(guardian);
        vm.expectRevert(VerifierRegistry.NotOwner.selector);
        registry.propose(JOINSPLIT, address(next));
        registry.propose(JOINSPLIT, address(next));
        vm.warp(block.timestamp + 14 days);
        vm.prank(alice);
        vm.expectRevert(VerifierRegistry.NotOwner.selector);
        registry.execute(JOINSPLIT);
    }

    function test_cancelByOwnerOrGuardian() public {
        registry.propose(JOINSPLIT, address(next));
        vm.prank(alice);
        vm.expectRevert(VerifierRegistry.NotOwnerOrGuardian.selector);
        registry.cancel(JOINSPLIT);
        vm.prank(guardian);
        registry.cancel(JOINSPLIT);
        vm.warp(block.timestamp + 14 days);
        vm.expectRevert(VerifierRegistry.NoProposal.selector);
        registry.execute(JOINSPLIT);

        registry.propose(JOINSPLIT, address(next));
        registry.cancel(JOINSPLIT); // owner
        vm.expectRevert(VerifierRegistry.NoProposal.selector);
        registry.cancel(JOINSPLIT);
    }

    function test_noExecuteAfterHatch() public {
        registry.propose(JOINSPLIT, address(next));
        pool.scheduleHatch(); // same 14 days
        vm.warp(block.timestamp + 14 days);
        pool.executeHatch();
        vm.expectRevert(VerifierRegistry.HatchTriggered.selector);
        registry.execute(JOINSPLIT);
        vm.expectRevert(VerifierRegistry.HatchTriggered.selector);
        registry.propose(SWAP, address(next));
        assertTrue(registry.verifierOf(JOINSPLIT) != address(next));
    }

    function test_executeWindowEndsAfterGrace() public {
        address before = registry.verifierOf(JOINSPLIT);
        registry.propose(JOINSPLIT, address(next));
        (, uint64 eta) = registry.proposals(JOINSPLIT);
        vm.warp(uint256(eta) + registry.GRACE_PERIOD() + 1);
        vm.expectRevert(VerifierRegistry.ProposalExpired.selector);
        registry.execute(JOINSPLIT);
        assertEq(registry.verifierOf(JOINSPLIT), before, "a stale proposal never lands");
    }

    function test_executeAtLastGraceSecond() public {
        registry.propose(JOINSPLIT, address(next));
        (, uint64 eta) = registry.proposals(JOINSPLIT);
        vm.warp(uint256(eta) + registry.GRACE_PERIOD());
        vm.expectRevert(VerifierRegistry.ProposalPending.selector); // still live: cannot be replaced
        registry.propose(JOINSPLIT, address(next));
        registry.execute(JOINSPLIT);
        assertEq(registry.verifierOf(JOINSPLIT), address(next));
    }

    function test_reproposeAfterExpiryRestartsDelay() public {
        registry.propose(JOINSPLIT, address(next));
        (, uint64 eta) = registry.proposals(JOINSPLIT);
        vm.warp(uint256(eta) + registry.GRACE_PERIOD() + 1);
        registry.propose(JOINSPLIT, address(next)); // expired: may be re-proposed, with a fresh delay
        (, eta) = registry.proposals(JOINSPLIT);
        assertEq(eta, block.timestamp + registry.MIN_DELAY());
        vm.expectRevert(VerifierRegistry.TooEarly.selector);
        registry.execute(JOINSPLIT);
        vm.warp(eta);
        registry.execute(JOINSPLIT);
        assertEq(registry.verifierOf(JOINSPLIT), address(next));
    }

    function test_proposeRejectsNonContracts() public {
        vm.expectRevert(VerifierRegistry.NotAContract.selector);
        registry.propose(JOINSPLIT, alice);
    }

    function test_constructorChecks() public {
        bytes32[] memory ids = new bytes32[](2);
        address[] memory vs = new address[](1);
        vm.expectRevert(VerifierRegistry.LengthMismatch.selector);
        new VerifierRegistry(address(1), ids, vs);

        vs = new address[](2);
        ids[0] = JOINSPLIT;
        ids[1] = JOINSPLIT;
        vs[0] = address(next);
        vs[1] = address(next);
        vm.expectRevert(VerifierRegistry.DuplicateId.selector);
        new VerifierRegistry(address(1), ids, vs);

        vs[1] = alice;
        ids[1] = SWAP;
        vm.expectRevert(VerifierRegistry.NotAContract.selector);
        new VerifierRegistry(address(1), ids, vs);
    }

    function test_poolRejectsMiswiring() public {
        address poolAddr = address(0xC001);
        bytes32[] memory ids = new bytes32[](1);
        address[] memory vs = new address[](1);
        ids[0] = JOINSPLIT;
        vs[0] = address(next);
        VerifierRegistry good = new VerifierRegistry(poolAddr, ids, vs);
        VerifierRegistry bad = new VerifierRegistry(address(0xBAD), ids, vs);
        Canaries c = new Canaries(IPoolEmergency(poolAddr));
        Canaries cBad = new Canaries(IPoolEmergency(address(0xBAD)));
        Hatch h = new Hatch(IPoolEmergency(poolAddr));
        Hatch hBad = new Hatch(IPoolEmergency(address(0xBAD)));

        _expectBadWiring(abi.encode(bad, address(c), address(h), address(this)), poolAddr);
        _expectBadWiring(abi.encode(good, address(cBad), address(h), address(this)), poolAddr);
        _expectBadWiring(abi.encode(good, address(c), address(hBad), address(this)), poolAddr);
        deployCodeTo("Pool.sol:Pool", abi.encode(good, address(c), address(h), address(this)), poolAddr);
        assertEq(address(Pool(poolAddr).registry()), address(good));
    }

    /// Regression for the review PoC "swapped roles pass the wiring check": Canaries and Hatch both
    /// point at the pool, so only the role markers tell them apart.
    function test_poolRejectsSwappedCanariesAndHatch() public {
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)) + 4);
        bytes32[] memory ids = new bytes32[](1);
        address[] memory vs = new address[](1);
        ids[0] = JOINSPLIT;
        vs[0] = address(new MockVerifier(true));
        VerifierRegistry r = new VerifierRegistry(predicted, ids, vs);
        Canaries c = new Canaries(IPoolEmergency(predicted));
        Hatch h = new Hatch(IPoolEmergency(predicted));
        vm.expectRevert(Pool.BadWiring.selector);
        new Pool(r, address(h), address(c), address(this)); // canaries <-> hatch swapped
    }

    function test_poolRejectsRoleConfusionAndAliasing() public {
        address poolAddr = address(0xC002);
        bytes32[] memory ids = new bytes32[](1);
        address[] memory vs = new address[](1);
        ids[0] = JOINSPLIT;
        vs[0] = address(next);
        VerifierRegistry r = new VerifierRegistry(poolAddr, ids, vs);
        Canaries c = new Canaries(IPoolEmergency(poolAddr));
        Hatch h = new Hatch(IPoolEmergency(poolAddr));
        Hatch h2 = new Hatch(IPoolEmergency(poolAddr));

        _expectBadWiring(abi.encode(r, address(h), address(c), address(this)), poolAddr); // swapped
        _expectBadWiring(abi.encode(r, address(r), address(h), address(this)), poolAddr); // registry as canaries
        _expectBadWiring(abi.encode(r, address(c), address(r), address(this)), poolAddr); // registry as hatch
        _expectBadWiring(abi.encode(r, address(h), address(h), address(this)), poolAddr); // one contract, two roles
        _expectBadWiring(abi.encode(r, address(c), address(c), address(this)), poolAddr); // one contract, two roles
        _expectBadWiring(abi.encode(h2, address(c), address(h), address(this)), poolAddr); // hatch as registry
        _expectBadWiring(abi.encode(r, address(h2), address(h), address(this)), poolAddr); // a 2nd hatch as canaries
        deployCodeTo("Pool.sol:Pool", abi.encode(r, address(c), address(h), address(this)), poolAddr);
        assertEq(Pool(poolAddr).canaries(), address(c));
        assertEq(Pool(poolAddr).hatch(), address(h));
    }

    function test_roleMarkersAreDistinct() public view {
        assertTrue(registry.ROLE() != canaries.ROLE());
        assertTrue(registry.ROLE() != hatch.ROLE());
        assertTrue(canaries.ROLE() != hatch.ROLE());
    }

    /// Run Pool's constructor at `where` (like deployCodeTo) and expect BadWiring.
    function _expectBadWiring(bytes memory args, address where) internal {
        vm.etch(where, abi.encodePacked(vm.getCode("Pool.sol:Pool"), args));
        (bool ok, bytes memory ret) = where.call("");
        assertFalse(ok);
        assertEq(bytes4(ret), Pool.BadWiring.selector);
        vm.etch(where, "");
    }
}
