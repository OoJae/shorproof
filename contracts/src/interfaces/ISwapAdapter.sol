// SPDX-License-Identifier: Apache-2.0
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

/// @notice What Pool v3's batch settlement also needs: the venue's fee for a round trip on
///         `route` (in, then back out), in basis points. It bounds how far a batch's price may
///         favour the side that trades on the AMM over the side that doesn't (docs/BATCH.md).
interface IBatchAdapter is ISwapAdapter {
    function roundTripFeeBps(bytes calldata route) external view returns (uint256);
}
