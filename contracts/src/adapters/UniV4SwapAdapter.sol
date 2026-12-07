// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {IBatchAdapter} from "../interfaces/ISwapAdapter.sol";
import {IERC20Minimal} from "../interfaces/IERC20Minimal.sol";
import {IPoolManagerV4, IUnlockCallbackV4, PoolKey, SwapParams} from "../interfaces/IUniswapV4.sol";

/// @title Exact-input, single-hop swaps on one Uniswap v4 PoolManager, for one Shorproof pool
/// @notice `route` is abi.encode(PoolKey). Only hookless pools of two ERC-20s are accepted: a hook
///         could take part of the trade, and native ETH isn't a pool asset. The whole `amountIn` must
///         be swapped (no price limit is set), so the Pool's note accounting is exact.
/// @dev    UNAUDITED. Holds no funds between calls: the Pool sends `amountIn` right before `swap`,
///         and the output goes straight from the PoolManager to the Pool.
contract UniV4SwapAdapter is IBatchAdapter, IUnlockCallbackV4 {
    /// @dev v4's LPFeeLibrary.DYNAMIC_FEE_FLAG: the fee is set per swap by a hook.
    uint24 internal constant DYNAMIC_FEE_FLAG = 0x800000;
    /// @dev TickMath.MIN_SQRT_PRICE + 1 and MAX_SQRT_PRICE - 1 (v4-core): "no limit" either way.
    uint160 internal constant MIN_LIMIT = 4295128740;
    uint160 internal constant MAX_LIMIT = 1461446703485210103287273052203988822378723970341;

    address public immutable pool;
    IPoolManagerV4 public immutable manager;

    error NotPool();
    error NotManager();
    error BadRoute();
    error HooksNotAllowed();
    error PartialFill();
    error NoOutput();
    error TransferFailed();

    constructor(address pool_, IPoolManagerV4 manager_) {
        pool = pool_;
        manager = manager_;
    }

    function swap(address tokenIn, address tokenOut, uint256 amountIn, bytes calldata route)
        external
        returns (uint256 amountOut)
    {
        if (msg.sender != pool) revert NotPool();
        if (route.length != 160) revert BadRoute();
        PoolKey memory key = abi.decode(route, (PoolKey));
        if (key.hooks != address(0)) revert HooksNotAllowed();
        bool zeroForOne;
        if (key.currency0 == tokenIn && key.currency1 == tokenOut) zeroForOne = true;
        else if (key.currency0 != tokenOut || key.currency1 != tokenIn) revert BadRoute();
        if (key.currency0 == address(0) || amountIn == 0 || amountIn > uint256(type(int256).max)) revert BadRoute();
        amountOut = abi.decode(manager.unlock(abi.encode(key, zeroForOne, amountIn)), (uint256));
    }

    /// @notice Twice the pool's static LP fee, in basis points, rounded up (fee is in pips:
    ///         3000 = 0.30% -> 60). Dynamic-fee pools have no fixed fee and are refused.
    function roundTripFeeBps(bytes calldata route) external pure returns (uint256) {
        if (route.length != 160) revert BadRoute();
        PoolKey memory key = abi.decode(route, (PoolKey));
        if (key.fee & DYNAMIC_FEE_FLAG != 0 || key.fee > 1_000_000) revert BadRoute();
        return (2 * uint256(key.fee) + 99) / 100;
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(manager)) revert NotManager();
        (PoolKey memory key, bool zeroForOne, uint256 amountIn) = abi.decode(data, (PoolKey, bool, uint256));
        int256 delta = manager.swap(
            key,
            SwapParams({
                zeroForOne: zeroForOne,
                amountSpecified: -int256(amountIn),
                sqrtPriceLimitX96: zeroForOne ? MIN_LIMIT : MAX_LIMIT
            }),
            ""
        );
        int128 d0 = int128(delta >> 128);
        int128 d1 = int128(delta);
        (int128 dIn, int128 dOut) = zeroForOne ? (d0, d1) : (d1, d0);
        if (dIn >= 0 || uint256(int256(-dIn)) != amountIn) revert PartialFill();
        if (dOut <= 0) revert NoOutput();
        (address cIn, address cOut) = zeroForOne ? (key.currency0, key.currency1) : (key.currency1, key.currency0);

        manager.sync(cIn);
        _transfer(cIn, address(manager), amountIn);
        manager.settle();
        uint256 amountOut = uint256(int256(dOut));
        manager.take(cOut, pool, amountOut);
        return abi.encode(amountOut);
    }

    function _transfer(address token, address to, uint256 amount) private {
        (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20Minimal.transfer, (to, amount)));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
