// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

/// @notice What the Pool needs from a swap venue. The Pool sends exactly `amountIn` of `tokenIn`
///         to the adapter, calls `swap`, and measures what came back: an adapter can't report its
///         way out of delivering. It must spend all of `amountIn` (or revert) and send the output
///         to the Pool.
interface ISwapAdapter {
    function swap(address tokenIn, address tokenOut, uint256 amountIn, bytes calldata route)
        external
        returns (uint256 amountOut);
}
