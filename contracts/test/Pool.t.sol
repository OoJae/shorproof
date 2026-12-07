// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {Test, console2} from "forge-std/Test.sol";
import {Pool} from "../src/Pool.sol";
import {PoseidonMerkleTree} from "../src/tree/PoseidonMerkleTree.sol";
import {IVerifier} from "../src/interfaces/IVerifier.sol";
import {JoinsplitVerifier} from "../src/verifiers/generated/JoinsplitVerifier.sol";
import {MockERC20} from "./mocks/MockERC20.sol";

/// End-to-end with a REAL proof: the scenario (test/fixtures/joinsplit/scenario.json) was built by
/// packages/sdk/scripts/make-joinsplit-fixture.ts and proven by circuits/scripts/build-verifier.sh.
contract PoolTest is Test {
    uint256 constant P = 21888242871839275222246405745257275088548364400416034343698204186575808495617;

    string sc;
    Pool pool;
    MockERC20 token;
    address alice = makeAddr("alice");

    function setUp() public {
        sc = vm.readFile("test/fixtures/joinsplit/scenario.json");
        vm.chainId(vm.parseJsonUint(sc, ".chainId"));
        JoinsplitVerifier verifier = new JoinsplitVerifier();
        address poolAddr = vm.parseJsonAddress(sc, ".pool");
        address tokenAddr = vm.parseJsonAddress(sc, ".token");
        deployCodeTo("Pool.sol:Pool", abi.encode(IVerifier(address(verifier)), address(this)), poolAddr);
        deployCodeTo("MockERC20.sol:MockERC20", tokenAddr);
        pool = Pool(poolAddr);
        token = MockERC20(tokenAddr);
        pool.setAsset(tokenAddr, true, uint128(1_000e18));
        token.mint(alice, 1_000e18);
        vm.prank(alice);
        token.approve(poolAddr, type(uint256).max);
    }

    function _shield() internal returns (uint256 leaf) {
        vm.prank(alice);
        leaf = pool.shield(address(token), uint128(vm.parseJsonUint(sc, ".shieldAmount")), vm.parseJsonUint(sc, ".partialNote"), hex"5e1f");
    }

    function _tx() internal view returns (Pool.Transaction memory t) {
        t.proof = vm.readFileBinary("test/fixtures/joinsplit/proof");
        t.root = vm.parseJsonUint(sc, ".rootAfterShield");
        uint256[] memory nf = vm.parseJsonUintArray(sc, ".nullifiers");
        uint256[] memory cm = vm.parseJsonUintArray(sc, ".commitments");
        t.nullifiers = [nf[0], nf[1]];
        t.commitments = [cm[0], cm[1]];
        t.token = address(token);
        t.publicOut = uint128(vm.parseJsonUint(sc, ".publicOut"));
        t.fee = uint128(vm.parseJsonUint(sc, ".fee"));
        t.recipient = vm.parseJsonAddress(sc, ".recipient");
        t.relayer = vm.parseJsonAddress(sc, ".relayer");
        t.deadline = uint64(vm.parseJsonUint(sc, ".deadline"));
        t.encryptedOutputs = [vm.parseJsonBytes(sc, ".encryptedOutputs[0]"), vm.parseJsonBytes(sc, ".encryptedOutputs[1]")];
    }

    // ------------------------------------------------------------------ happy path

    function test_shieldComputesCommitmentAndRootOnChain() public {
        uint256 g = gasleft();
        uint256 leaf = _shield();
        console2.log("shield gas:", g - gasleft());
        assertEq(leaf, 0);
        assertEq(pool.currentRoot(), vm.parseJsonUint(sc, ".rootAfterShield"), "on-chain root == SDK root");
        assertEq(token.balanceOf(address(pool)), 100e18);
    }

    function test_extHashMatchesSdk() public view {
        Pool.Transaction memory t = _tx();
        assertEq(pool.extHash(t.recipient, t.relayer, t.deadline, t.encryptedOutputs), vm.parseJsonUint(sc, ".extHash"));
    }

    function test_realProof_transferAndUnshield() public {
        _shield();
        Pool.Transaction memory t = _tx();
        vm.prank(t.relayer); // anyone can submit; the relayer is bound by ext_hash regardless
        uint256 g = gasleft();
        pool.transact(t);
        console2.log("transact gas (verify + 2 nullifiers + 2 leaves + root):", g - gasleft());

        assertEq(token.balanceOf(t.recipient), 7e18, "unshielded to recipient");
        assertEq(token.balanceOf(t.relayer), 3e18, "relayer fee");
        assertEq(token.balanceOf(address(pool)), 90e18, "60 + 30 stay shielded");
        assertTrue(pool.nullifierSpent(t.nullifiers[0]));
        assertTrue(pool.nullifierSpent(t.nullifiers[1]));
        assertEq(pool.nextLeafIndex(), 3);
    }

    // ------------------------------------------------------------------ attacks

    function test_replayRejected() public {
        _shield();
        Pool.Transaction memory t = _tx();
        pool.transact(t);
        vm.expectRevert(Pool.NullifierAlreadySpent.selector);
        pool.transact(t);
    }

    function test_redirectedRecipientRejected() public {
        _shield();
        Pool.Transaction memory t = _tx();
        t.recipient = makeAddr("thief");
        vm.expectRevert(); // ext_hash differs -> proof fails inside the verifier
        pool.transact(t);
    }

    function test_redirectedFeeRejected() public {
        _shield();
        Pool.Transaction memory t = _tx();
        t.relayer = makeAddr("frontrunner");
        vm.expectRevert();
        pool.transact(t);
    }

    function test_swappedCiphertextRejected() public {
        _shield();
        Pool.Transaction memory t = _tx();
        t.encryptedOutputs[0] = hex"deadbeef";
        vm.expectRevert();
        pool.transact(t);
    }

    function test_inflatedUnshieldRejected() public {
        _shield();
        Pool.Transaction memory t = _tx();
        t.publicOut += 1;
        vm.expectRevert();
        pool.transact(t);
    }

    function test_unknownRootRejected() public {
        _shield();
        Pool.Transaction memory t = _tx();
        t.root = 12345;
        vm.expectRevert(Pool.UnknownRoot.selector);
        pool.transact(t);
    }

    function test_proofBeforeShieldRejected() public {
        // The root only exists once the shield has happened on-chain.
        vm.expectRevert(Pool.UnknownRoot.selector);
        pool.transact(_tx());
    }

    function test_nonCanonicalNullifierRejected() public {
        _shield();
        Pool.Transaction memory t = _tx();
        t.nullifiers[0] += P; // same field element, different uint: must not be a fresh nullifier
        vm.expectRevert(Pool.NotInField.selector);
        pool.transact(t);
    }

    function test_expiredRejected() public {
        _shield();
        Pool.Transaction memory t = _tx();
        t.deadline = uint64(block.timestamp - 1);
        vm.expectRevert(Pool.Expired.selector);
        pool.transact(t);
    }

    function test_unlistedAssetRejected() public {
        _shield();
        Pool.Transaction memory t = _tx();
        t.token = address(0xdead);
        vm.expectRevert(Pool.AssetNotListed.selector);
        pool.transact(t);
    }

    // ------------------------------------------------------------------ shield rules

    function test_capEnforced() public {
        pool.setAsset(address(token), true, 50e18);
        vm.expectRevert(Pool.CapExceeded.selector);
        _shield();
    }

    function test_shieldDisabled() public {
        pool.setAsset(address(token), false, 1_000e18);
        vm.expectRevert(Pool.ShieldDisabled.selector);
        _shield();
    }

    function test_feeOnTransferTokenRejected() public {
        token.setFeeBps(10);
        vm.expectRevert(Pool.FeeOnTransferToken.selector);
        _shield();
    }

    function test_nonCanonicalPartialRejected() public {
        vm.prank(alice);
        vm.expectRevert(Pool.NotInField.selector);
        pool.shield(address(token), 1e18, P, "");
    }

    function test_delistingNeverTrapsFunds() public {
        _shield();
        pool.setAsset(address(token), false, 0); // owner stops deposits...
        pool.transact(_tx()); // ...but withdrawals still work
        assertEq(token.balanceOf(vm.parseJsonAddress(sc, ".recipient")), 7e18);
    }

    function test_onlyOwnerConfiguresAssets() public {
        vm.prank(alice);
        vm.expectRevert(Pool.NotOwner.selector);
        pool.setAsset(address(token), true, type(uint128).max);
    }

    function test_twoStepOwnership() public {
        pool.transferOwnership(alice);
        assertEq(pool.owner(), address(this));
        vm.prank(alice);
        pool.acceptOwnership();
        assertEq(pool.owner(), alice);
    }
}
