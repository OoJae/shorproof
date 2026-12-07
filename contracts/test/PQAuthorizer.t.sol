// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {Test, console2} from "forge-std/Test.sol";
import {PQAuthorizer} from "../src/gov/PQAuthorizer.sol";
import {Pool} from "../src/Pool.sol";
import {Canaries} from "../src/emergency/Canaries.sol";
import {V1Fixture} from "./helpers/V1Fixture.sol";

contract PingTarget {
    uint256 public last;
    address public caller;

    function ping(uint256 x) external {
        last = x;
        caller = msg.sender;
    }

    function fail() external pure {
        revert("nope");
    }
}

/// Re-enters the authorizer with the signature it was called with; records whether that worked.
contract Reenterer {
    bytes public replay;
    bool public reentered;
    bytes public innerError;

    function arm(bytes calldata call) external {
        replay = call;
    }

    function poke() external {
        (bool ok, bytes memory err) = msg.sender.call(replay);
        reentered = ok;
        innerError = err;
    }
}

/// Signs like packages/pqauth (same seed and derivations), so tests can authorize any action.
abstract contract PQSigner is Test {
    uint256 internal constant LEN = 67;
    string internal vec;
    bytes32 internal seed;
    bytes32 internal pubSeed;
    bytes32 internal root;
    uint8 internal height;
    bytes32[] internal pqLeaves;

    function _loadVectors() internal {
        vec = vm.readFile("../vectors/pqauth.json");
        seed = vm.parseJsonBytes32(vec, ".seed");
        pubSeed = vm.parseJsonBytes32(vec, ".pubSeed");
        root = vm.parseJsonBytes32(vec, ".root");
        height = uint8(vm.parseJsonUint(vec, ".height"));
        pqLeaves = vm.parseJsonBytes32Array(vec, ".leaves");
    }

    function _chain(uint256 i, uint256 j, uint256 from, uint256 to, bytes32 x)
        internal
        view
        returns (bytes32)
    {
        for (uint256 s = from; s < to; ++s) {
            x = keccak256(abi.encodePacked(bytes1(0x01), pubSeed, uint32(i), uint8(j), uint8(s), x));
        }
        return x;
    }

    function _digits(bytes32 digest) internal pure returns (uint256[LEN] memory d) {
        uint256 checksum;
        for (uint256 j; j < 64; ++j) {
            d[j] = (uint256(digest) >> (252 - 4 * j)) & 15;
            checksum += 15 - d[j];
        }
        for (uint256 k; k < 3; ++k) {
            d[64 + k] = (checksum >> (8 - 4 * k)) & 15;
        }
    }

    function _sign(uint256 i, bytes32 digest) internal view returns (bytes32[LEN] memory sig) {
        uint256[LEN] memory d = _digits(digest);
        for (uint256 j; j < LEN; ++j) {
            bytes32 start = keccak256(abi.encodePacked("shorproof/pqauth/sk", seed, uint32(i), uint8(j)));
            sig[j] = _chain(i, j, 0, d[j], start);
        }
    }

    function _path(uint256 i) internal view returns (bytes32[] memory path) {
        path = new bytes32[](height);
        bytes32[] memory level = pqLeaves;
        uint256 k = i;
        for (uint256 l; l < height; ++l) {
            path[l] = level[k ^ 1];
            bytes32[] memory next = new bytes32[](level.length / 2);
            for (uint256 n; n < next.length; ++n) {
                next[n] = keccak256(
                    abi.encodePacked(
                        bytes1(0x03), pubSeed, uint8(l + 1), uint32(n), level[2 * n], level[2 * n + 1]
                    )
                );
            }
            level = next;
            k >>= 1;
        }
    }

    struct Signed {
        uint64 deadline;
        bytes32[LEN] sig;
        bytes32[] path;
    }

    /// Key `i`'s signature for `target.call(data)` (no submission, so expectRevert can target execute).
    function _signed(PQAuthorizer a, uint64 i, address target, bytes memory data)
        internal
        view
        returns (Signed memory s)
    {
        s.deadline = uint64(block.timestamp + 1 hours);
        s.sig = _sign(i, a.messageDigest(target, 0, data, i, s.deadline));
        s.path = _path(i);
    }

    /// Signs and submits `target.call(data)` as key `i`.
    function _exec(PQAuthorizer a, uint64 i, address target, bytes memory data)
        internal
        returns (bytes memory)
    {
        Signed memory s = _signed(a, i, target, data);
        return a.execute(target, 0, data, i, s.deadline, s.sig, s.path);
    }
}

contract PQAuthorizerTest is PQSigner {
    PQAuthorizer auth;
    PingTarget target;

    function setUp() public {
        _loadVectors();
        vm.chainId(vm.parseJsonUint(vec, ".action.chainId"));
        vm.warp(1_900_000_000);
        address at = vm.parseJsonAddress(vec, ".action.authorizer");
        deployCodeTo("PQAuthorizer.sol:PQAuthorizer", abi.encode(root, pubSeed, height), at);
        auth = PQAuthorizer(payable(at));
        deployCodeTo("PQAuthorizer.t.sol:PingTarget", vm.parseJsonAddress(vec, ".action.target"));
        target = PingTarget(vm.parseJsonAddress(vec, ".action.target"));
    }

    function _vectorCall() internal view returns (address t, bytes memory data, uint64 i, uint64 deadline) {
        t = vm.parseJsonAddress(vec, ".action.target");
        data = vm.parseJsonBytes(vec, ".action.data");
        i = uint64(vm.parseJsonUint(vec, ".action.index"));
        deadline = uint64(vm.parseJsonUint(vec, ".action.deadline"));
    }

    function _vectorSig() internal view returns (bytes32[LEN] memory sig) {
        bytes32[] memory s = vm.parseJsonBytes32Array(vec, ".sig");
        for (uint256 j; j < LEN; ++j) {
            sig[j] = s[j];
        }
    }

    // ------------------------------------------------------------------ cross-language

    function test_matchesTheTypeScriptSigner() public {
        (address t, bytes memory data, uint64 i, uint64 deadline) = _vectorCall();
        bytes32 digest = auth.messageDigest(t, 0, data, i, deadline);
        assertEq(digest, vm.parseJsonBytes32(vec, ".digest"), "message digest");
        bytes32[LEN] memory sig = _vectorSig();
        assertEq(auth.wotsLeaf(digest, i, sig), vm.parseJsonBytes32(vec, ".leaf"), "leaf");
        assertEq(
            auth.rootFrom(vm.parseJsonBytes32(vec, ".leaf"), i, vm.parseJsonBytes32Array(vec, ".path")), root
        );
        // and this file's Solidity signer agrees with the TS one
        bytes32[LEN] memory mine = _sign(i, digest);
        for (uint256 j; j < LEN; ++j) {
            assertEq(mine[j], sig[j]);
        }

        bytes32[] memory path = vm.parseJsonBytes32Array(vec, ".path");
        uint256 g = gasleft();
        auth.execute(t, 0, data, i, deadline, sig, path);
        console2.log("execute gas (height 3, incl. the target call):", g - gasleft());
        assertEq(target.last(), 42);
        assertEq(target.caller(), address(auth));
        assertEq(auth.nextIndex(), i + 1);
    }

    // ------------------------------------------------------------------ one-time keys

    function test_aSignatureWorksOnce_andLowerIndexesDie() public {
        (address t, bytes memory data, uint64 i, uint64 deadline) = _vectorCall();
        bytes32[LEN] memory sig = _vectorSig();
        bytes32[] memory path = vm.parseJsonBytes32Array(vec, ".path");
        auth.execute(t, 0, data, i, deadline, sig, path);
        vm.expectRevert(PQAuthorizer.IndexUsed.selector);
        auth.execute(t, 0, data, i, deadline, sig, path);
        bytes memory ping7 = abi.encodeCall(PingTarget.ping, (7));
        Signed memory s2 = _signed(auth, 2, address(target), ping7);
        vm.expectRevert(PQAuthorizer.IndexUsed.selector);
        auth.execute(address(target), 0, ping7, 2, s2.deadline, s2.sig, s2.path);
        _exec(auth, 6, address(target), abi.encodeCall(PingTarget.ping, (7)));
        assertEq(target.last(), 7);
    }

    function test_refusesExpiredTamperedOrMisplaced() public {
        (address t, bytes memory data, uint64 i, uint64 deadline) = _vectorCall();
        bytes32[LEN] memory sig = _vectorSig();
        bytes32[] memory path = vm.parseJsonBytes32Array(vec, ".path");

        vm.warp(uint256(deadline) + 1);
        vm.expectRevert(PQAuthorizer.Expired.selector);
        auth.execute(t, 0, data, i, deadline, sig, path);
        vm.warp(1_900_000_000);

        // other data, value, target or index under the same signature
        vm.expectRevert(PQAuthorizer.BadSignature.selector);
        auth.execute(t, 0, abi.encodeCall(PingTarget.ping, (43)), i, deadline, sig, path);
        vm.expectRevert(PQAuthorizer.BadSignature.selector);
        auth.execute(t, 1, data, i, deadline, sig, path);
        vm.expectRevert(PQAuthorizer.BadSignature.selector);
        auth.execute(address(this), 0, data, i, deadline, sig, path);
        vm.expectRevert(PQAuthorizer.BadSignature.selector);
        auth.execute(t, 0, data, i + 1, deadline, sig, path);

        // a broken signature value or path
        bytes32[LEN] memory bad = sig;
        bad[66] = bytes32(uint256(bad[66]) ^ 1);
        vm.expectRevert(PQAuthorizer.BadSignature.selector);
        auth.execute(t, 0, data, i, deadline, bad, path);
        path[1] = bytes32(uint256(path[1]) ^ 1);
        vm.expectRevert(PQAuthorizer.BadSignature.selector);
        auth.execute(t, 0, data, i, deadline, sig, path);

        vm.expectRevert(PQAuthorizer.BadPathLength.selector);
        auth.execute(t, 0, data, i, deadline, sig, new bytes32[](2));
        vm.expectRevert(PQAuthorizer.Exhausted.selector);
        auth.execute(t, 0, data, 8, deadline, sig, new bytes32[](3));
        assertEq(auth.nextIndex(), 0);
    }

    /// Any single changed signature value is caught, wherever it is.
    function testFuzz_anyTamperFails(uint8 j, uint256 flip) public {
        flip = bound(flip, 1, type(uint256).max);
        (address t, bytes memory data, uint64 i, uint64 deadline) = _vectorCall();
        bytes32[LEN] memory sig = _vectorSig();
        sig[j % LEN] = bytes32(uint256(sig[j % LEN]) ^ flip);
        vm.expectRevert(PQAuthorizer.BadSignature.selector);
        auth.execute(t, 0, data, i, deadline, sig, vm.parseJsonBytes32Array(vec, ".path"));
    }

    function test_aRevertingCallBurnsNothing() public {
        bytes memory data = abi.encodeCall(PingTarget.fail, ());
        Signed memory s = _signed(auth, 1, address(target), data);
        vm.expectRevert(
            abi.encodeWithSelector(
                PQAuthorizer.CallFailed.selector, abi.encodeWithSignature("Error(string)", "nope")
            )
        );
        auth.execute(address(target), 0, data, 1, s.deadline, s.sig, s.path);
        assertEq(auth.nextIndex(), 0, "a failed call must not consume the index");
        // ...and nobody can burn it with too little gas either: the whole execution reverts.
    }

    function test_reentryCantReuseTheIndex() public {
        Reenterer r = new Reenterer();
        bytes memory data = abi.encodeCall(Reenterer.poke, ());
        uint64 deadline = uint64(block.timestamp + 1 hours);
        bytes32 digest = auth.messageDigest(address(r), 0, data, 3, deadline);
        bytes memory call = abi.encodeCall(
            PQAuthorizer.execute, (address(r), 0, data, 3, deadline, _sign(3, digest), _path(3))
        );
        r.arm(call);
        (bool ok,) = address(auth).call(call);
        assertTrue(ok);
        assertFalse(r.reentered(), "the same signature ran twice");
        assertEq(bytes4(r.innerError()), PQAuthorizer.IndexUsed.selector);
        assertEq(auth.nextIndex(), 4);
    }

    // ------------------------------------------------------------------ rotation

    function test_rotationOnlyBySignature_andVoidsOldSignatures() public {
        vm.expectRevert(PQAuthorizer.OnlySelf.selector);
        auth.rotateKeys(bytes32(uint256(1)), pubSeed, 3);

        // Pre-sign an action under the current root, then rotate (to the same keys, for the test).
        (address t, bytes memory data, uint64 i, uint64 deadline) = _vectorCall();
        bytes32[LEN] memory oldSig = _vectorSig();
        bytes32[] memory oldPath = vm.parseJsonBytes32Array(vec, ".path");
        _exec(auth, 0, address(auth), abi.encodeCall(PQAuthorizer.rotateKeys, (root, pubSeed, height)));
        assertEq(auth.nextIndex(), 0, "a new tree starts at 0");
        // Same root here, so index 5's old signature is still for this root; a real rotation
        // changes the root and with it every digest. Check that the digest binds the root:
        assertEq(auth.messageDigest(t, 0, data, i, deadline), vm.parseJsonBytes32(vec, ".digest"));
        vm.store(address(auth), bytes32(uint256(0)), bytes32(uint256(0xbeef))); // slot 0 = root
        vm.expectRevert(PQAuthorizer.BadSignature.selector);
        auth.execute(t, 0, data, i, deadline, oldSig, oldPath);

        vm.expectRevert(PQAuthorizer.BadHeight.selector);
        new PQAuthorizer(root, pubSeed, 21);
    }
}

/// The authorizer as the Pool's owner (and so the VerifierRegistry's): every admin power needs a
/// hash-based signature, and the old EOA owner has none left.
contract PQAuthorizerOwnsPoolTest is PQSigner, V1Fixture {
    function test_takesOverPoolOwnership() public {
        _loadVectors();
        vm.warp(1_900_000_000);
        _deployMockSystem(address(0xB0A1), Canaries(payable(address(0))));
        PQAuthorizer auth = new PQAuthorizer(root, pubSeed, height);

        pool.transferOwnership(address(auth));
        _exec(auth, 0, address(pool), abi.encodeCall(Pool.acceptOwnership, ()));
        assertEq(pool.owner(), address(auth));

        address g2 = makeAddr("guardian2");
        vm.expectRevert(Pool.NotOwner.selector);
        pool.setGuardian(g2); // the old EOA owner
        _exec(auth, 1, address(pool), abi.encodeCall(Pool.setGuardian, (g2)));
        assertEq(pool.guardian(), g2);

        // A timelocked change still waits its delay: the authorizer changes who signs, not the rules.
        _exec(auth, 2, address(pool), abi.encodeCall(Pool.scheduleHatch, ()));
        bytes memory exec = abi.encodeCall(Pool.executeHatch, ());
        Signed memory s = _signed(auth, 3, address(pool), exec);
        vm.expectRevert(
            abi.encodeWithSelector(
                PQAuthorizer.CallFailed.selector, abi.encodeWithSelector(Pool.HatchNotReady.selector)
            )
        );
        auth.execute(address(pool), 0, exec, 3, s.deadline, s.sig, s.path);
        assertEq(auth.nextIndex(), 3, "the reverted call consumed nothing");
    }
}
