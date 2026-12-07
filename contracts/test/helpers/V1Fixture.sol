// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {Test} from "forge-std/Test.sol";
import {Pool} from "../../src/Pool.sol";
import {VerifierRegistry} from "../../src/verifiers/VerifierRegistry.sol";
import {Canaries} from "../../src/emergency/Canaries.sol";
import {Hatch} from "../../src/emergency/Hatch.sol";
import {IPoolEmergency} from "../../src/interfaces/IPoolEmergency.sol";
import {Poseidon2} from "../../src/hash/Poseidon2.sol";
import {MerkleZeros} from "../../src/tree/MerkleZeros.sol";
import {JoinsplitVerifier} from "../../src/verifiers/generated/JoinsplitVerifier.sol";
import {MockERC20} from "../mocks/MockERC20.sol";
import {MockVerifier} from "../mocks/MockVerifier.sol";

/// Shared deployment + note math for the v1 tests.
/// - `_deployRealFixture()`: the real JoinsplitVerifier at the scenario's pool/token addresses, so the
///   real proof in test/fixtures/joinsplit verifies (its ext_hash binds chainId and pool address).
/// - `_deployMockSystem()`: an accept-everything verifier, to model forged proofs and to drive many
///   transacts cheaply (rate limits, pro-rata hatch payouts).
/// `leaves` mirrors the pool's tree for the notes a test inserts, to rebuild Merkle paths.
abstract contract V1Fixture is Test {
    uint256 internal constant P = Poseidon2.P;
    uint256 internal constant T_AUTH = 0x53500001;
    uint256 internal constant T_NK = 0x53500002;
    uint256 internal constant T_NPK = 0x53500003;
    uint256 internal constant T_CM = 0x53500004;
    uint256 internal constant T_NF = 0x53500005;
    uint256 internal constant T_NODE = 0x53500006;
    uint256 internal constant T_PNOTE = 0x53500007;
    bytes32 internal constant JOINSPLIT = "JOINSPLIT";

    uint128 internal constant CAP = 1_000e18;
    uint128 internal constant CAPACITY = 1_000e18;
    uint128 internal constant REFILL = 1e18; // per second

    Pool internal pool;
    VerifierRegistry internal registry;
    Canaries internal canaries;
    Hatch internal hatch;
    MockERC20 internal token;
    address internal guardian = makeAddr("guardian");
    address internal alice = makeAddr("alice");
    uint256[] internal leaves;
    string internal sc;

    // ------------------------------------------------------------------ deployment

    /// Registry/Canaries/Hatch are bound to `poolAddr` first, then Pool is deployed exactly there
    /// (what the deploy script does with CREATE-address prediction).
    function _deployAt(address poolAddr, address verifier, Canaries canaries_) internal {
        bytes32[] memory ids = new bytes32[](1);
        address[] memory vs = new address[](1);
        ids[0] = JOINSPLIT;
        vs[0] = verifier;
        registry = new VerifierRegistry(poolAddr, ids, vs);
        canaries = address(canaries_) == address(0) ? new Canaries(IPoolEmergency(poolAddr)) : canaries_;
        hatch = new Hatch(IPoolEmergency(poolAddr));
        deployCodeTo(
            "Pool.sol:Pool", abi.encode(registry, address(canaries), address(hatch), address(this)), poolAddr
        );
        pool = Pool(poolAddr);
        pool.setGuardian(guardian);
    }

    function _deployRealFixture(Canaries canaries_) internal {
        sc = vm.readFile("test/fixtures/joinsplit/scenario.json");
        vm.chainId(vm.parseJsonUint(sc, ".chainId"));
        JoinsplitVerifier verifier = new JoinsplitVerifier();
        address tokenAddr = vm.parseJsonAddress(sc, ".token");
        _deployAt(vm.parseJsonAddress(sc, ".pool"), address(verifier), canaries_);
        deployCodeTo("MockERC20.sol:MockERC20", tokenAddr);
        token = MockERC20(tokenAddr);
        pool.setAsset(tokenAddr, true, CAP, CAPACITY, REFILL);
        token.mint(alice, 1_000e18);
        vm.prank(alice);
        token.approve(address(pool), type(uint256).max);
    }

    function _deployMockSystem(address poolAddr, Canaries canaries_) internal {
        _deployAt(poolAddr, address(new MockVerifier(true)), canaries_);
        token = new MockERC20();
        pool.setAsset(address(token), true, CAP, CAPACITY, REFILL);
        token.mint(alice, 1_000_000e18);
        vm.prank(alice);
        token.approve(address(pool), type(uint256).max);
    }

    // ------------------------------------------------------------------ real scenario (fixture)

    function _shieldFixture() internal returns (uint256 leaf) {
        vm.prank(alice);
        leaf = pool.shield(
            address(token),
            uint128(vm.parseJsonUint(sc, ".shieldAmount")),
            vm.parseJsonUint(sc, ".partialNote"),
            hex"5e1f"
        );
        leaves.push(vm.parseJsonUint(sc, ".shieldCommitment"));
    }

    function _fixtureTx() internal view returns (Pool.Transaction memory t) {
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
        t.encryptedOutputs =
            [vm.parseJsonBytes(sc, ".encryptedOutputs[0]"), vm.parseJsonBytes(sc, ".encryptedOutputs[1]")];
    }

    /// Submit the real proof and mirror its two output leaves.
    function _transactFixture() internal {
        Pool.Transaction memory t = _fixtureTx();
        pool.transact(t);
        leaves.push(t.commitments[0]);
        leaves.push(t.commitments[1]);
    }

    // ------------------------------------------------------------------ mock-verifier transacts

    /// A transact the mock verifier accepts: spends two made-up nullifiers, inserts `cm0`, `cm1`
    /// (e.g. a forged note), and sends `publicOut` to `to`.
    function _mockTx(uint256 nfSeed, uint256 cm0, uint256 cm1, uint128 publicOut, address to)
        internal
        view
        returns (Pool.Transaction memory t)
    {
        t.root = pool.currentRoot();
        t.nullifiers = [
            uint256(keccak256(abi.encode("nf0", nfSeed))) % P,
            uint256(keccak256(abi.encode("nf1", nfSeed))) % P
        ];
        t.commitments = [cm0, cm1];
        t.token = address(token);
        t.publicOut = publicOut;
        t.recipient = to;
        t.deadline = type(uint64).max;
    }

    function _forgeTx(uint256 nfSeed, uint256 cm0, uint256 cm1, uint128 publicOut, address to) internal {
        pool.transact(_mockTx(nfSeed, cm0, cm1, publicOut, to));
        leaves.push(cm0);
        leaves.push(cm1);
    }

    // ------------------------------------------------------------------ note math (circuits/lib)

    function _npk(uint256 sk) internal pure returns (uint256) {
        return Poseidon2.hash2(T_NPK, Poseidon2.hash2(T_AUTH, sk));
    }

    function _partial(uint256 sk, uint256 rho, uint256 policy) internal pure returns (uint256) {
        return Poseidon2.hash4(T_PNOTE, _npk(sk), rho, policy);
    }

    function _cm(uint256 sk, uint256 rho, address asset, uint256 value) internal pure returns (uint256) {
        return Poseidon2.hash4(T_CM, _partial(sk, rho, 0), uint256(uint160(asset)), value);
    }

    function _nf(uint256 sk, uint256 cm, uint256 position) internal pure returns (uint256) {
        return Poseidon2.hash4(T_NF, Poseidon2.hash2(T_NK, sk), cm, position);
    }

    /// Shield an owner note (policy 0) with key `sk` and randomness `rho`.
    function _shieldNote(uint256 sk, uint256 rho, uint128 value) internal returns (uint256 leaf) {
        vm.prank(alice);
        leaf = pool.shield(address(token), value, _partial(sk, rho, 0), "");
        leaves.push(_cm(sk, rho, address(token), value));
    }

    /// Sibling path for leaf `index` of the mirrored tree (leaf level first) and the implied root.
    function _pathAndRoot(uint256 index) internal view returns (uint256[32] memory path, uint256 root) {
        uint256[] memory level = leaves;
        uint256 idx = index;
        for (uint256 h; h < 32; ++h) {
            uint256 sib = idx ^ 1;
            path[h] = sib < level.length ? level[sib] : MerkleZeros.zero(h);
            uint256[] memory next = new uint256[]((level.length + 1) / 2);
            for (uint256 i; i < next.length; ++i) {
                uint256 r = 2 * i + 1 < level.length ? level[2 * i + 1] : MerkleZeros.zero(h);
                next[i] = Poseidon2.hash3(T_NODE, level[2 * i], r);
            }
            level = next;
            idx >>= 1;
        }
        root = level[0];
    }

    function _opening(uint256 sk, uint256 rho, uint128 value, uint32 position)
        internal
        view
        returns (Hatch.NoteOpening memory n)
    {
        (uint256[32] memory path,) = _pathAndRoot(position);
        n = Hatch.NoteOpening({
            sk: sk,
            ownerSk: 0,
            paramsHash: 0,
            asset: address(token),
            value: value,
            rho: rho,
            policyHash: 0,
            position: position,
            path: path
        });
    }

    /// Hatch claim commitment: the spending key is part of the preimage (a nullifier alone can leak).
    function _claimCommitment(uint256 sk, uint256 nf, address recipient, bytes32 salt)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(sk, nf, recipient, salt));
    }

    function _triggerHatchByGovernance() internal {
        pool.scheduleHatch();
        vm.warp(block.timestamp + pool.HATCH_DELAY());
        pool.executeHatch();
    }
}
