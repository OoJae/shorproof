// SPDX-License-Identifier: MIT
pragma solidity ^0.8.30;

/// @notice The slice of Uniswap v4's PoolManager that the swap adapter uses, written against v4's
///         published interface (v4-core v4.0.0). Types are ABI-identical to v4's: `Currency` and
///         `IHooks` are addresses, `BalanceDelta` is an int256 packing (amount0 << 128 | amount1).
struct PoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

struct SwapParams {
    bool zeroForOne;
    int256 amountSpecified; // negative = exact input
    uint160 sqrtPriceLimitX96;
}

interface IPoolManagerV4 {
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData)
        external
        returns (int256 swapDelta);
    function sync(address currency) external;
    function settle() external payable returns (uint256 paid);
    function take(address currency, address to, uint256 amount) external;
}

interface IUnlockCallbackV4 {
    function unlockCallback(bytes calldata data) external returns (bytes memory);
}
