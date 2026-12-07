// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {Script, console2} from "forge-std/Script.sol";
import {Pool} from "../src/Pool.sol";
import {VerifierRegistry} from "../src/verifiers/VerifierRegistry.sol";
import {Canaries} from "../src/emergency/Canaries.sol";
import {IPoolEmergency} from "../src/interfaces/IPoolEmergency.sol";
import {IPoolManagerV4, PoolKey} from "../src/interfaces/IUniswapV4.sol";
import {UniV4SwapAdapter} from "../src/adapters/UniV4SwapAdapter.sol";
import {V4MiniQuoter} from "../src/periphery/V4MiniQuoter.sol";
import {JoinsplitVerifier} from "../src/verifiers/generated/JoinsplitVerifier.sol";
import {SwapVerifier} from "../src/verifiers/generated/SwapVerifier.sol";

interface IERC20Approve {
    function approve(address spender, uint256 amount) external returns (bool);
    function balanceOf(address who) external view returns (uint256);
}

interface IV4Init {
    function initialize(PoolKey memory key, uint160 sqrtPriceX96) external returns (int24);
}

struct ModifyLiquidityParams {
    int24 tickLower;
    int24 tickUpper;
    int256 liquidityDelta;
    bytes32 salt;
}

interface IV4LiquidityRouter {
    function modifyLiquidity(PoolKey memory key, ModifyLiquidityParams memory params, bytes memory hookData)
        external
        payable
        returns (int256);
}

/// Testnet (46630) only: Pool v2 (private swaps, docs/SWAP.md) with its own emergency layer, plus
/// our own Uniswap v4 instance, because there is no official v4 deployment on testnet.
///
///   1. Uniswap v4 PoolManager and PoolModifyLiquidityTest from test/fixtures/v4 (v4-core v4.0.0,
///      BUSL-1.1, testnet use only; rebuild with script/v4/build-v4-artifacts.sh), and our
///      V4MiniQuoter (same call shape as Uniswap's V4Quoter) for wallets' minimum-output quotes.
///   2. Two hookless 0.3% stock/stock pools at a made-up price of 1:1, AMZN/AMD and PLTR/NFLX,
///      each with LIQUIDITY full-range liquidity (about 2 shares per side) from the deployer.
///   3. JoinsplitVerifier and SwapVerifier, then, by CREATE-address prediction:
///      UniV4SwapAdapter -> VerifierRegistry -> Canaries -> Hatch -> Pool.
///   4. Guardian, the five faucet stocks listed (same caps as v1), and both routes queued.
///
/// Routes wait LOOSEN_DELAY (2 days). Then run `applyRoutes(pool)` within GRACE_PERIOD (7 days).
/// The deployer is the owner; the guardian is TESTNET_GUARDIAN (defaults to the deployer).
/// UNAUDITED. Review before running; this repo never runs it with --broadcast on its own.
contract DeployPoolV2 is Script {
    uint256 constant ROBINHOOD_TESTNET = 46630;
    uint128 constant CAP = 1_000e18;
    uint128 constant OUTFLOW_CAPACITY = 250e18;
    uint128 constant OUTFLOW_REFILL_PER_SEC = uint128(250e18) / 1 days;

    uint160 constant PRICE_1 = 79228162514264337593543950336; // sqrt(1) * 2^96
    int24 constant TICK_LOWER = -887220; // full range for tick spacing 60
    int24 constant TICK_UPPER = 887220;
    uint24 constant FEE = 3000;
    int24 constant TICK_SPACING = 60;
    int256 constant LIQUIDITY = 2e18; // at price 1, full range takes ~LIQUIDITY of each token
    uint256 constant APPROVE = 2.01e18;

    address constant TSLA = 0xC9f9c86933092BbbfFF3CCb4b105A4A94bf3Bd4E;
    address constant AMD = 0x71178BAc73cBeb415514eB542a8995b82669778d;
    address constant AMZN = 0x5884aD2f920c162CFBbACc88C9C51AA75eC09E02;
    address constant NFLX = 0x3b8262A63d25f0477c4DDE23F83cfe22Cb768C93;
    address constant PLTR = 0x1FBE1a0e43594b3455993B5dE5Fd0A7A266298d0;

    struct Deployed {
        address manager;
        address lpRouter;
        address quoter;
        address joinsplitVerifier;
        address swapVerifier;
        address adapter;
        address registry;
        address canaries;
        address hatch;
        Pool pool;
    }

    /// The two test pools. currency0 < currency1, as v4 requires.
    function poolKeys() public pure returns (PoolKey[2] memory keys) {
        keys[0] = _key(AMD, AMZN);
        keys[1] = _key(NFLX, PLTR);
    }

    function routes() public pure returns (bytes[2] memory r) {
        PoolKey[2] memory keys = poolKeys();
        for (uint256 i; i < 2; ++i) r[i] = abi.encode(keys[i]);
    }

    function run() external returns (Deployed memory d) {
        require(block.chainid == ROBINHOOD_TESTNET, "testnet (46630) only");
        uint256 pk = vm.envUint("TESTNET_DEPLOYER_PRIVATE_KEY");
        address deployer = vm.addr(pk);
        address guardian = vm.envOr("TESTNET_GUARDIAN", deployer);
        PoolKey[2] memory keys = poolKeys();
        for (uint256 i; i < 2; ++i) {
            require(IERC20Approve(keys[i].currency0).balanceOf(deployer) >= APPROVE, "deployer lacks currency0 shares");
            require(IERC20Approve(keys[i].currency1).balanceOf(deployer) >= APPROVE, "deployer lacks currency1 shares");
        }

        vm.startBroadcast(pk);

        // 1. Our own Uniswap v4 on testnet.
        d.manager = _create(vm.getCode("test/fixtures/v4/PoolManager.json"), abi.encode(deployer));
        d.lpRouter = _create(vm.getCode("test/fixtures/v4/PoolModifyLiquidityTest.json"), abi.encode(d.manager));
        d.quoter = address(new V4MiniQuoter(IPoolManagerV4(d.manager)));

        // 2. Stock/stock pools with deployer liquidity.
        for (uint256 i; i < 2; ++i) {
            IV4Init(d.manager).initialize(keys[i], PRICE_1);
            IERC20Approve(keys[i].currency0).approve(d.lpRouter, APPROVE);
            IERC20Approve(keys[i].currency1).approve(d.lpRouter, APPROVE);
            IV4LiquidityRouter(d.lpRouter).modifyLiquidity(
                keys[i], ModifyLiquidityParams(TICK_LOWER, TICK_UPPER, LIQUIDITY, 0), ""
            );
        }

        // 3. Verifiers, then the pool and everything bound to its predicted address.
        d.joinsplitVerifier = address(new JoinsplitVerifier());
        d.swapVerifier = address(new SwapVerifier());
        // The next five CREATEs are back to back, so the pool lands at nonce + 4.
        address predicted = vm.computeCreateAddress(deployer, vm.getNonce(deployer) + 4);
        d.adapter = address(new UniV4SwapAdapter(predicted, IPoolManagerV4(d.manager)));
        bytes32[] memory ids = new bytes32[](3);
        address[] memory targets = new address[](3);
        (ids[0], targets[0]) = ("JOINSPLIT", d.joinsplitVerifier);
        (ids[1], targets[1]) = ("SWAP", d.swapVerifier);
        (ids[2], targets[2]) = ("SWAP_ADAPTER", d.adapter);
        d.registry = address(new VerifierRegistry(predicted, ids, targets));
        d.canaries = address(new Canaries(IPoolEmergency(predicted)));
        // Hatch and Pool come from their artifacts: embedding every creation code would push this
        // script contract itself past the 98,304-byte code size limit.
        d.hatch = _create(vm.getCode("Hatch.sol:Hatch"), abi.encode(predicted));
        d.pool = Pool(_create(vm.getCode("Pool.sol:Pool"), abi.encode(d.registry, d.canaries, d.hatch, deployer)));
        require(address(d.pool) == predicted, "pool address prediction failed");

        // 4. Admin setup.
        d.pool.setGuardian(guardian);
        address[5] memory stocks = [TSLA, AMD, AMZN, NFLX, PLTR];
        for (uint256 i; i < stocks.length; ++i) {
            d.pool.setAsset(stocks[i], true, CAP, OUTFLOW_CAPACITY, OUTFLOW_REFILL_PER_SEC);
        }
        bytes[2] memory r = routes();
        for (uint256 i; i < 2; ++i) d.pool.queueRoute(r[i]);

        vm.stopBroadcast();

        console2.log("PoolManager (v4, ours):", d.manager);
        console2.log("PoolModifyLiquidityTest:", d.lpRouter);
        console2.log("V4MiniQuoter:", d.quoter);
        console2.log("JoinsplitVerifier:", d.joinsplitVerifier);
        console2.log("SwapVerifier:", d.swapVerifier);
        console2.log("UniV4SwapAdapter:", d.adapter);
        console2.log("VerifierRegistry:", d.registry);
        console2.log("Canaries:", d.canaries);
        console2.log("Hatch:", d.hatch);
        console2.log("Pool v2:", address(d.pool));
        console2.log("Guardian:", guardian);
        console2.log("Routes apply after:", block.timestamp + d.pool.LOOSEN_DELAY());
        for (uint256 i; i < 2; ++i) console2.logBytes(r[i]);
    }

    /// Second step, at least LOOSEN_DELAY after `run`: allowlist both routes.
    function applyRoutes(Pool pool) external {
        require(block.chainid == ROBINHOOD_TESTNET, "testnet (46630) only");
        uint256 pk = vm.envUint("TESTNET_DEPLOYER_PRIVATE_KEY");
        bytes[2] memory r = routes();
        vm.startBroadcast(pk);
        for (uint256 i; i < 2; ++i) pool.applyRoute(r[i]);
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
