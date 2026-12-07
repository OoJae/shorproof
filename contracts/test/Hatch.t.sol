// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {console2} from "forge-std/Test.sol";
import {Hatch} from "../src/emergency/Hatch.sol";
import {Pool} from "../src/Pool.sol";
import {Canaries} from "../src/emergency/Canaries.sol";
import {Poseidon2} from "../src/hash/Poseidon2.sol";
import {V1Fixture} from "./helpers/V1Fixture.sol";

/// Hatch claims against REAL notes: the joinsplit scenario (packages/sdk/scripts/make-joinsplit-fixture.ts)
/// shields 100 for sk 0x1234 (rho 0xaa, leaf 0), then the real proof spends it into
/// 60 for sk 0x9999 (rho 0xcc, leaf 1) and 30 change for sk 0x1234 (rho 0xdd, leaf 2), unshielding 7 + 3 fee.
contract HatchRealNotesTest is V1Fixture {
    uint256 constant OWNER_SK = 0x1234;
    uint256 constant RECIPIENT_SK = 0x9999;
    address bob = makeAddr("bob");
    address carol = makeAddr("carol");
    address thief = makeAddr("thief");
    bytes32 constant S1 = keccak256("s1");
    bytes32 constant S2 = keccak256("s2");
    uint256 t0;

    function setUp() public {
        _deployRealFixture(Canaries(payable(address(0))));
        _shieldFixture();
        _transactFixture();
        _triggerHatchByGovernance();
        t0 = block.timestamp;
    }

    function _note1() internal view returns (Hatch.NoteOpening memory) {
        return _opening(RECIPIENT_SK, 0xcc, 60e18, 1);
    }

    function _note2() internal view returns (Hatch.NoteOpening memory) {
        return _opening(OWNER_SK, 0xdd, 30e18, 2);
    }

    function _commitFor(Hatch.NoteOpening memory n, address recipient, bytes32 salt)
        internal
        returns (uint256 nf)
    {
        nf = _nf(n.sk, leaves[n.position], n.position);
        hatch.commit(_claimCommitment(n.sk, nf, recipient, salt));
    }

    function _toRevealWindow() internal {
        vm.warp(t0 + hatch.COMMIT_WINDOW());
    }

    function _toPayout() internal {
        vm.warp(t0 + hatch.COMMIT_WINDOW() + hatch.REVEAL_WINDOW());
    }

    // ------------------------------------------------------------------ consistency with SDK / circuits

    function test_noteMathMatchesSdkAndVectors() public view {
        string memory vec = vm.readFile("../vectors/shorproof-v1.json");
        assertEq(Poseidon2.hash2(T_AUTH, OWNER_SK), vm.parseJsonUint(vec, ".note.auth"));
        assertEq(Poseidon2.hash2(T_NK, OWNER_SK), vm.parseJsonUint(vec, ".note.nk"));
        assertEq(_npk(OWNER_SK), vm.parseJsonUint(vec, ".note.npk"));
        // The real proof's outputs are exactly the notes we will claim...
        uint256[] memory cms = vm.parseJsonUintArray(sc, ".commitments");
        assertEq(cms[0], _cm(RECIPIENT_SK, 0xcc, address(token), 60e18));
        assertEq(cms[1], _cm(OWNER_SK, 0xdd, address(token), 30e18));
        // ...and the nullifier it published is the one Hatch derives for the shielded note.
        uint256[] memory nfs = vm.parseJsonUintArray(sc, ".nullifiers");
        assertEq(nfs[0], _nf(OWNER_SK, vm.parseJsonUint(sc, ".shieldCommitment"), 0));
        (, uint256 root) = _pathAndRoot(0);
        assertEq(root, pool.hatchRoot(), "mirrored tree == on-chain tree");
    }

    // ------------------------------------------------------------------ happy path

    function test_claim_realNotes_endToEnd() public {
        uint256 nf1 = _commitFor(_note1(), bob, S1);
        uint256 nf2 = _commitFor(_note2(), carol, S2);
        _toRevealWindow();
        Hatch.NoteOpening memory n1 = _note1();
        assertEq(hatch.nullifierOf(n1), nf1);
        uint256 g = gasleft();
        hatch.reveal(n1, bob, S1);
        console2.log("hatch reveal gas (41 Poseidon2 permutations):", g - gasleft());
        hatch.reveal(_note2(), carol, S2);
        assertEq(hatch.totalClaimed(address(token)), 90e18);

        vm.expectRevert(Hatch.RevealWindowOpen.selector);
        hatch.withdraw(nf1);
        _toPayout();
        assertEq(hatch.payoutOf(nf1), 60e18);
        hatch.withdraw(nf1);
        hatch.withdraw(nf2);
        assertEq(token.balanceOf(bob), 60e18);
        assertEq(token.balanceOf(carol), 30e18);
        assertEq(token.balanceOf(address(pool)), 0);
        vm.expectRevert(Hatch.AlreadyPaid.selector);
        hatch.withdraw(nf1);
    }

    // ------------------------------------------------------------------ rejections

    function test_spentNullifierRejected() public {
        Hatch.NoteOpening memory spent = _opening(OWNER_SK, 0xaa, 100e18, 0);
        _commitFor(spent, bob, S1);
        _toRevealWindow();
        vm.expectRevert(Hatch.NullifierSpent.selector);
        hatch.reveal(spent, bob, S1);
    }

    function test_wrongPathRejected() public {
        _commitFor(_note1(), bob, S1);
        _toRevealWindow();
        Hatch.NoteOpening memory n = _note1();
        n.path[0] ^= 1;
        vm.expectRevert(Hatch.NotInHatchTree.selector);
        hatch.reveal(n, bob, S1);
        n = _note1();
        n.position = 2; // right path, wrong position
        vm.expectRevert(Hatch.NotInHatchTree.selector);
        hatch.reveal(n, bob, S1);
        n = _note1();
        n.value = 61e18; // inflated value changes cm
        vm.expectRevert(Hatch.NotInHatchTree.selector);
        hatch.reveal(n, bob, S1);
        n = _note1();
        n.sk = OWNER_SK; // someone else's key: npk differs
        vm.expectRevert(Hatch.NotInHatchTree.selector);
        hatch.reveal(n, bob, S1);
    }

    function test_nonCanonicalInputsRejected() public {
        _toRevealWindow();
        Hatch.NoteOpening memory n = _note1();
        n.sk += P; // same field element: must not open a second claim slot
        vm.expectRevert(Hatch.NotInField.selector);
        hatch.reveal(n, bob, S1);
        n = _note1();
        n.path[5] += P;
        vm.expectRevert(Hatch.NotInField.selector);
        hatch.reveal(n, bob, S1);
    }

    function test_revealWithoutCommitRejected() public {
        _commitFor(_note1(), bob, S1);
        _toRevealWindow();
        vm.expectRevert(Hatch.NoCommit.selector);
        hatch.reveal(_note1(), carol, S1); // recipient is bound
        vm.expectRevert(Hatch.NoCommit.selector);
        hatch.reveal(_note1(), bob, S2); // salt is bound
        vm.expectRevert(Hatch.NoCommit.selector);
        hatch.reveal(_note2(), bob, S1); // nf is bound
    }

    function test_commitAfterWindowRejected() public {
        vm.warp(t0 + hatch.COMMIT_WINDOW() - 1);
        _commitFor(_note1(), bob, S1); // last second: fine
        vm.warp(t0 + hatch.COMMIT_WINDOW());
        uint256 nf = _nf(OWNER_SK, leaves[2], 2);
        vm.expectRevert(Hatch.CommitWindowClosed.selector);
        hatch.commit(_claimCommitment(OWNER_SK, nf, carol, S2));
    }

    function test_revealWindowBounds() public {
        _commitFor(_note1(), bob, S1);
        vm.warp(t0 + hatch.COMMIT_WINDOW() - 1);
        vm.expectRevert(Hatch.NotRevealWindow.selector);
        hatch.reveal(_note1(), bob, S1);
        _toPayout();
        vm.expectRevert(Hatch.NotRevealWindow.selector);
        hatch.reveal(_note1(), bob, S1);
    }

    function test_doubleClaimRejected() public {
        _commitFor(_note1(), bob, S1);
        vm.warp(t0 + 1 days);
        _commitFor(_note1(), bob, S2); // a second, later commitment for the same note
        _toRevealWindow();
        hatch.reveal(_note1(), bob, S1);
        vm.expectRevert(Hatch.NotEarlier.selector);
        hatch.reveal(_note1(), bob, S1);
        vm.expectRevert(Hatch.NotEarlier.selector);
        hatch.reveal(_note1(), bob, S2);
        assertEq(hatch.totalClaimed(address(token)), 60e18, "counted once");
    }

    /// Someone else learns sk (e.g. leaked backup) and races the owner: the earliest commitment
    /// wins regardless of reveal order.
    function test_earlierCommitBeatsLaterReveal() public {
        uint256 nf = _commitFor(_note1(), bob, S1); // the owner, right after the trigger
        vm.warp(t0 + 5 days);
        _commitFor(_note1(), thief, S2);
        _toRevealWindow();
        hatch.reveal(_note1(), thief, S2); // thief reveals first...
        (address r,,,,) = hatch.claims(nf);
        assertEq(r, thief);
        hatch.reveal(_note1(), bob, S1); // ...the earlier commitment replaces it
        (r,,,,) = hatch.claims(nf);
        assertEq(r, bob);
        vm.expectRevert(Hatch.NotEarlier.selector);
        hatch.reveal(_note1(), thief, S2);
        assertEq(hatch.totalClaimed(address(token)), 60e18);
        _toPayout();
        hatch.withdraw(nf);
        assertEq(token.balanceOf(bob), 60e18);
        assertEq(token.balanceOf(thief), 0);
    }

    function test_withdrawRules() public {
        _toPayout();
        vm.expectRevert(Hatch.NoClaim.selector);
        hatch.withdraw(123);
        hatch.finalize(address(token));
        vm.expectRevert(Hatch.AlreadyFinalized.selector);
        hatch.finalize(address(token));
    }
}

/// Regression for the review's PoC (PocLeakedNf): a nullifier that leaked through a reverted
/// transact must NOT let anyone take the note's hatch claim. The claim commitment binds sk, which the
/// thief does not know until the owner reveals, and by then the commit window is closed.
contract HatchLeakedNullifierTest is V1Fixture {
    uint256 constant OWNER_SK = 0x1234;
    address noteOwner = makeAddr("noteOwner");
    address thief = makeAddr("thief");

    function setUp() public {
        _deployRealFixture(Canaries(payable(address(0))));
        _shieldFixture(); // note 0: 100e18 for sk 0x1234, rho 0xaa
    }

    function test_leakedNullifierCannotStealClaim() public {
        // The owner's withdrawal is in flight when the hatch triggers; it lands after and reverts,
        // leaving the note's nullifier public in calldata.
        Pool.Transaction memory t = _fixtureTx();
        _triggerHatchByGovernance();
        uint256 t0 = block.timestamp;
        vm.expectRevert(Pool.HatchActive.selector);
        pool.transact(t);
        uint256 leakedNf = t.nullifiers[0];
        assertFalse(pool.nullifierSpent(leakedNf), "note is unspent");

        // Thief commits first with everything it knows (nf, its address, its salt), in every
        // sk-less shape it could try; the owner commits an hour later.
        vm.startPrank(thief);
        hatch.commit(keccak256(abi.encode(leakedNf, thief, bytes32("t")))); // the old format
        hatch.commit(_claimCommitment(0, leakedNf, thief, bytes32("t"))); // guessed sk
        hatch.commit(_claimCommitment(leakedNf, leakedNf, thief, bytes32("t"))); // nf as sk
        vm.stopPrank();
        vm.warp(t0 + 1 hours);
        vm.prank(noteOwner);
        hatch.commit(_claimCommitment(OWNER_SK, leakedNf, noteOwner, bytes32("o")));

        // Reveal window: the owner reveals (sk becomes public), the thief replays the opening.
        vm.warp(t0 + hatch.COMMIT_WINDOW());
        Hatch.NoteOpening memory n = _opening(OWNER_SK, 0xaa, 100e18, 0);
        assertEq(hatch.nullifierOf(n), leakedNf);
        vm.prank(noteOwner);
        hatch.reveal(n, noteOwner, bytes32("o"));
        vm.startPrank(thief);
        vm.expectRevert(Hatch.NoCommit.selector);
        hatch.reveal(n, thief, bytes32("t"));
        // Knowing sk now is too late: commitments are closed.
        vm.expectRevert(Hatch.CommitWindowClosed.selector);
        hatch.commit(_claimCommitment(OWNER_SK, leakedNf, thief, bytes32("t")));
        vm.stopPrank();

        vm.warp(t0 + hatch.COMMIT_WINDOW() + hatch.REVEAL_WINDOW());
        hatch.withdraw(leakedNf);
        assertEq(token.balanceOf(noteOwner), 100e18, "owner keeps the note");
        assertEq(token.balanceOf(thief), 0);
    }
}

contract HatchBeforeTriggerTest is V1Fixture {
    function setUp() public {
        vm.warp(1_700_000_000);
        _deployMockSystem(address(0xB003), Canaries(payable(address(0))));
    }

    function test_nothingBeforeTrigger() public {
        vm.expectRevert(Hatch.HatchNotTriggered.selector);
        hatch.commit(bytes32(uint256(1)));
        vm.expectRevert(Hatch.HatchNotTriggered.selector);
        hatch.withdraw(1);
    }
}

/// Forged notes (a broken verifier accepts anything) dilute claims pro rata, and total payouts
/// never exceed what the pool actually holds.
contract HatchProRataTest is V1Fixture {
    address bob = makeAddr("bob");

    function setUp() public {
        vm.warp(1_700_000_000);
        _deployMockSystem(address(0xB002), Canaries(payable(address(0))));
    }

    struct N {
        uint256 sk;
        uint256 rho;
        uint128 value;
        uint32 pos;
    }

    function _claimAll(N[] memory ns) internal returns (uint256[] memory nfs) {
        uint256 t0 = block.timestamp;
        nfs = new uint256[](ns.length);
        for (uint256 i; i < ns.length; ++i) {
            nfs[i] = _nf(ns[i].sk, leaves[ns[i].pos], ns[i].pos);
            hatch.commit(_claimCommitment(ns[i].sk, nfs[i], address(uint160(0x1000 + i)), bytes32(i)));
        }
        vm.warp(t0 + hatch.COMMIT_WINDOW());
        for (uint256 i; i < ns.length; ++i) {
            hatch.reveal(
                _opening(ns[i].sk, ns[i].rho, ns[i].value, ns[i].pos),
                address(uint160(0x1000 + i)),
                bytes32(i)
            );
        }
        vm.warp(t0 + hatch.COMMIT_WINDOW() + hatch.REVEAL_WINDOW());
        for (uint256 i; i < ns.length; ++i) {
            hatch.withdraw(nfs[i]);
        }
    }

    function test_proRata_forgedNoteDilutesEveryone() public {
        N[] memory ns = new N[](3);
        ns[0] = N(11, 1, 100e18, uint32(_shieldNote(11, 1, 100e18)));
        ns[1] = N(12, 2, 50e18, uint32(_shieldNote(12, 2, 50e18)));
        uint256 forged = _cm(13, 3, address(token), 150e18); // backed by nothing
        _forgeTx(1, forged, 0, 0, address(0));
        ns[2] = N(13, 3, 150e18, uint32(leaves.length - 2));
        _triggerHatchByGovernance();

        _claimAll(ns);
        assertEq(hatch.totalClaimed(address(token)), 300e18);
        assertEq(hatch.balanceSnapshot(address(token)), 150e18);
        assertEq(token.balanceOf(address(0x1000)), 50e18);
        assertEq(token.balanceOf(address(0x1001)), 25e18);
        assertEq(token.balanceOf(address(0x1002)), 75e18);
        assertEq(token.balanceOf(address(pool)), 0);
    }

    function test_proRata_roundsDownNeverOverpays() public {
        N[] memory ns = new N[](3);
        ns[0] = N(21, 1, 1, uint32(_shieldNote(21, 1, 1)));
        ns[1] = N(22, 2, 1, uint32(_shieldNote(22, 2, 1)));
        _forgeTx(1, _cm(23, 3, address(token), 1), 0, 0, address(0));
        ns[2] = N(23, 3, 1, uint32(leaves.length - 2));
        _triggerHatchByGovernance();
        _claimAll(ns); // each is owed 2/3 of a unit: all round to 0
        assertEq(token.balanceOf(address(pool)), 2);
    }

    /// Fuzz: random honest deposits, forged notes and a forged drain before the trigger. Per asset,
    /// sum(payouts) <= snapshot, each payout <= its value, and everyone is paid in full when the
    /// pool is solvent.
    /// forge-config: default.fuzz.runs = 48
    function test_fuzz_payoutsNeverExceedBalance(uint128[4] memory vals, uint8 forgedMask, uint128 drain)
        public
    {
        N[] memory ns = new N[](4);
        uint256 deposited;
        for (uint256 i; i < 4; ++i) {
            uint128 v = uint128(bound(vals[i], 1, 200e18));
            uint256 sk = 100 + i;
            if (forgedMask & (1 << i) != 0) {
                _forgeTx(i + 1, _cm(sk, i, address(token), v), 0, 0, address(0));
                ns[i] = N(sk, i, v, uint32(leaves.length - 2));
            } else {
                ns[i] = N(sk, i, v, uint32(_shieldNote(sk, i, v)));
                deposited += v;
            }
        }
        drain = uint128(bound(drain, 0, deposited / 48)); // within the exit-floor burst
        if (drain != 0) _forgeTx(99, 0, 0, drain, bob);
        _triggerHatchByGovernance();
        uint256 bal = token.balanceOf(address(pool));

        _claimAll(ns);
        uint256 paid;
        uint256 total;
        for (uint256 i; i < 4; ++i) {
            uint256 got = token.balanceOf(address(uint160(0x1000 + i)));
            assertLe(got, ns[i].value);
            paid += got;
            total += ns[i].value;
        }
        assertLe(paid, bal, "payouts exceed the pool balance");
        assertEq(token.balanceOf(address(pool)), bal - paid);
        if (total <= bal) assertEq(paid, total, "solvent pool pays in full");
    }
}

/// Agent sub-account notes (policyHash != 0, docs/SWAP.md): only the owner named in the policy can
/// claim them in the hatch; the agent, which knows the note key, cannot.
contract HatchAgentNotesTest is V1Fixture {
    uint256 constant T_POLICY = 0x53500008;
    uint256 constant OWNER_SK = 0x5555;
    uint256 constant AGENT_SK = 0x7777;
    uint256 constant PARAMS = 0xabc;
    uint256 constant RHO = 0x42;
    uint128 constant VALUE = 20e18;
    address ownerWallet = makeAddr("owner");
    address agentWallet = makeAddr("agent");
    bytes32 constant SALT = keccak256("salt");
    uint256 t0;

    function _policy(uint256 ownerSk) internal pure returns (uint256) {
        return Poseidon2.hash3(T_POLICY, _npk(ownerSk), PARAMS);
    }

    function _agentCm() internal view returns (uint256) {
        uint256 partialNote = Poseidon2.hash4(T_PNOTE, _npk(AGENT_SK), RHO, _policy(OWNER_SK));
        return Poseidon2.hash4(T_CM, partialNote, uint256(uint160(address(token))), VALUE);
    }

    function setUp() public {
        _deployMockSystem(makeAddr("pool"), Canaries(payable(address(0))));
        _shieldNote(0x1111, 0x1, 50e18); // leaf 0: funds in the pool
        _forgeTx(1, _agentCm(), 0, 0, address(0)); // leaves 1, 2: the agent note (as a swap would make it)
        _triggerHatchByGovernance();
        t0 = block.timestamp;
    }

    function _agentOpening(uint256 ownerSk) internal view returns (Hatch.NoteOpening memory n) {
        (uint256[32] memory path,) = _pathAndRoot(1);
        n = Hatch.NoteOpening({
            sk: AGENT_SK,
            ownerSk: ownerSk,
            paramsHash: PARAMS,
            asset: address(token),
            value: VALUE,
            rho: RHO,
            policyHash: _policy(OWNER_SK),
            position: 1,
            path: path
        });
    }

    function test_ownerClaimsAgentNote() public {
        uint256 nf = _nf(AGENT_SK, _agentCm(), 1);
        hatch.commit(_claimCommitment(OWNER_SK, nf, ownerWallet, SALT));
        vm.warp(t0 + hatch.COMMIT_WINDOW());
        assertEq(hatch.reveal(_agentOpening(OWNER_SK), ownerWallet, SALT), nf);
        (address recipient,,,,) = hatch.claims(nf);
        assertEq(recipient, ownerWallet);
    }

    function test_agentCannotClaimWithItsOwnKey() public {
        uint256 nf = _nf(AGENT_SK, _agentCm(), 1);
        hatch.commit(_claimCommitment(AGENT_SK, nf, agentWallet, SALT));
        vm.warp(t0 + hatch.COMMIT_WINDOW());
        // The claim key for an agent note is the owner's key, so the agent's commitment doesn't count.
        vm.expectRevert(Hatch.NoCommit.selector);
        hatch.reveal(_agentOpening(OWNER_SK), agentWallet, SALT);
    }

    function test_wrongOwnerKeyRejected() public {
        vm.warp(t0 + hatch.COMMIT_WINDOW());
        vm.expectRevert(Hatch.NotPolicyOwner.selector);
        hatch.reveal(_agentOpening(0x6666), agentWallet, SALT);
    }
}
