// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {Script, console2} from "forge-std/Script.sol";
import {BatchPool} from "../src/BatchPool.sol";
import {Pool} from "../src/Pool.sol";
import {PoolKey} from "../src/interfaces/IUniswapV4.sol";
import {V4MiniQuoter} from "../src/periphery/V4MiniQuoter.sol";
import {JoinsplitVerifier} from "../src/verifiers/generated/JoinsplitVerifier.sol";
import {SwapVerifier} from "../src/verifiers/generated/SwapVerifier.sol";
import {OrderVerifier} from "../src/verifiers/generated/OrderVerifier.sol";
import {BatchVerifier} from "../src/verifiers/generated/BatchVerifier.sol";

/// Testnet (46630) only: Pool v3 (BatchPool: Pool v2 plus sealed-size batch auctions, docs/BATCH.md)
/// with its own emergency layer, on the Uniswap v4 instance that DeployPoolV2 deployed.
///
///   1. Reuses Pool v2's V4MiniQuoter, its PoolManager and the two stock/stock pools (AMZN/AMD and
///      PLTR/NFLX, 0.3%), so v2 swaps and v3 batches trade against the same liquidity.
///   2. JoinsplitVerifier, SwapVerifier, OrderVerifier and BatchVerifier, then, by CREATE-address
///      prediction: UniV4SwapAdapter -> VerifierRegistry -> Canaries -> BatchHatch -> BatchPool.
///      The registry holds JOINSPLIT, SWAP, SWAP_ADAPTER, ORDER and BATCH. The adapter reports
///      `roundTripFeeBps` (60 for a 0.3% pool), which BatchPool reads to widen its price check.
///   3. Guardian, the five faucet stocks listed (same caps as v2), and both routes queued.
///
/// Routes wait LOOSEN_DELAY (2 days). Then run `applyRoutes(pool)` within GRACE_PERIOD (7 days).
/// Batch orders and settlements need an allowed route too, so nothing trades before then.
/// The deployer is the owner; the guardian is TESTNET_GUARDIAN (defaults to the deployer).
/// UNAUDITED. Review before running; this repo never runs it with --broadcast on its own.
contract DeployPoolV3 is Script {
    uint256 constant ROBINHOOD_TESTNET = 46630;
    uint128 constant CAP = 1_000e18;
    uint128 constant OUTFLOW_CAPACITY = 250e18;
    uint128 constant OUTFLOW_REFILL_PER_SEC = uint128(250e18) / 1 days;

    uint24 constant FEE = 3000;
    int24 constant TICK_SPACING = 60;

    /// Pool v2's V4MiniQuoter (packages/chain POOL_V2_TESTNET.swap.quoter); its manager() is the
    /// PoolManager both pools live on.
    address constant V2_QUOTER = 0x00ddD022f8D01A28359F932b65e3d7c1Cd540372;

    address constant TSLA = 0xC9f9c86933092BbbfFF3CCb4b105A4A94bf3Bd4E;
    address constant AMD = 0x71178BAc73cBeb415514eB542a8995b82669778d;
    address constant AMZN = 0x5884aD2f920c162CFBbACc88C9C51AA75eC09E02;
    address constant NFLX = 0x3b8262A63d25f0477c4DDE23F83cfe22Cb768C93;
    address constant PLTR = 0x1FBE1a0e43594b3455993B5dE5Fd0A7A266298d0;

    struct Deployed {
        address manager;
        address quoter;
        address joinsplitVerifier;
        address swapVerifier;
        address orderVerifier;
        address batchVerifier;
        address adapter;
        address registry;
        address canaries;
        address hatch;
        BatchPool pool;
    }

    /// The two v2 test pools. currency0 < currency1, as v4 requires.
    function poolKeys() public pure returns (PoolKey[2] memory keys) {
        keys[0] = _key(AMD, AMZN);
        keys[1] = _key(NFLX, PLTR);
    }

    function routes() public pure returns (bytes[2] memory r) {
        PoolKey[2] memory keys = poolKeys();
        for (uint256 i; i < 2; ++i) {
            r[i] = abi.encode(keys[i]);
        }
    }

    function run() external returns (Deployed memory d) {
        require(block.chainid == ROBINHOOD_TESTNET, "testnet (46630) only");
        uint256 pk = vm.envUint("TESTNET_DEPLOYER_PRIVATE_KEY");
        address deployer = vm.addr(pk);
        address guardian = vm.envOr("TESTNET_GUARDIAN", deployer);
        require(V2_QUOTER.code.length != 0, "Pool v2's quoter is not deployed here");
        d.quoter = V2_QUOTER;
        d.manager = address(V4MiniQuoter(V2_QUOTER).manager());
        require(d.manager.code.length != 0, "the v4 PoolManager is not deployed here");

        vm.startBroadcast(pk);

        // 1. Verifiers. These link external libraries, which forge deploys and links only for
        //    `new` (vm.getCode returns them unlinked), so their ~18.6 KB creation codes are embedded
        //    here, and everything below comes from the artifacts to keep this script contract
        //    under the 98,304-byte code size limit.
        d.joinsplitVerifier = address(new JoinsplitVerifier());
        d.swapVerifier = address(new SwapVerifier());
        d.orderVerifier = address(new OrderVerifier());
        d.batchVerifier = address(new BatchVerifier());

        // 2. The pool and everything bound to its predicted address. The next five CREATEs are back
        //    to back, so the pool lands at nonce + 4.
        address predicted = vm.computeCreateAddress(deployer, vm.getNonce(deployer) + 4);
        d.adapter =
            _create(vm.getCode("UniV4SwapAdapter.sol:UniV4SwapAdapter"), abi.encode(predicted, d.manager));
        bytes32[] memory ids = new bytes32[](5);
        address[] memory targets = new address[](5);
        (ids[0], targets[0]) = ("JOINSPLIT", d.joinsplitVerifier);
        (ids[1], targets[1]) = ("SWAP", d.swapVerifier);
        (ids[2], targets[2]) = ("SWAP_ADAPTER", d.adapter);
        (ids[3], targets[3]) = ("ORDER", d.orderVerifier);
        (ids[4], targets[4]) = ("BATCH", d.batchVerifier);
        d.registry =
            _create(vm.getCode("VerifierRegistry.sol:VerifierRegistry"), abi.encode(predicted, ids, targets));
        d.canaries = _create(vm.getCode("Canaries.sol:Canaries"), abi.encode(predicted));
        d.hatch = _create(vm.getCode("BatchHatch.sol:BatchHatch"), abi.encode(predicted));
        d.pool = BatchPool(
            _create(
                vm.getCode("BatchPool.sol:BatchPool"), abi.encode(d.registry, d.canaries, d.hatch, deployer)
            )
        );
        require(address(d.pool) == predicted, "pool address prediction failed");

        // 3. Admin setup.
        d.pool.setGuardian(guardian);
        address[5] memory stocks = [TSLA, AMD, AMZN, NFLX, PLTR];
        for (uint256 i; i < stocks.length; ++i) {
            d.pool.setAsset(stocks[i], true, CAP, OUTFLOW_CAPACITY, OUTFLOW_REFILL_PER_SEC);
        }
        bytes[2] memory r = routes();
        for (uint256 i; i < 2; ++i) {
            d.pool.queueRoute(r[i]);
        }

        vm.stopBroadcast();

        console2.log("PoolManager (v4, Pool v2's):", d.manager);
        console2.log("V4MiniQuoter (Pool v2's):", d.quoter);
        console2.log("JoinsplitVerifier:", d.joinsplitVerifier);
        console2.log("SwapVerifier:", d.swapVerifier);
        console2.log("OrderVerifier:", d.orderVerifier);
        console2.log("BatchVerifier:", d.batchVerifier);
        console2.log("UniV4SwapAdapter:", d.adapter);
        console2.log("VerifierRegistry:", d.registry);
        console2.log("Canaries:", d.canaries);
        console2.log("BatchHatch:", d.hatch);
        console2.log("Pool v3 (BatchPool):", address(d.pool));
        console2.log("Guardian:", guardian);
        console2.log("Routes apply after:", block.timestamp + d.pool.LOOSEN_DELAY());
        for (uint256 i; i < 2; ++i) {
            console2.logBytes(r[i]);
        }
    }

    /// Second step, at least LOOSEN_DELAY after `run`: allowlist both routes.
    function applyRoutes(Pool pool) external {
        require(block.chainid == ROBINHOOD_TESTNET, "testnet (46630) only");
        uint256 pk = vm.envUint("TESTNET_DEPLOYER_PRIVATE_KEY");
        bytes[2] memory r = routes();
        vm.startBroadcast(pk);
        for (uint256 i; i < 2; ++i) {
            pool.applyRoute(r[i]);
        }
        vm.stopBroadcast();
    }

    function _key(address a, address b) private pure returns (PoolKey memory) {
        (address c0, address c1) = a < b ? (a, b) : (b, a);
        return PoolKey(c0, c1, FEE, TICK_SPACING, address(0));
    }

    function _create(bytes memory code, bytes memory args) private returns (address addr) {
        bytes memory init = abi.encodePacked(code, args);
        assembly ("memory-safe") {
            addr := create(0, add(init, 0x20), mload(init))
        }
        require(addr != address(0), "create failed");
    }
}
