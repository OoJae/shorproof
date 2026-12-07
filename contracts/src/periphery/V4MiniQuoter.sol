// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.30;

import {IPoolManagerV4, IUnlockCallbackV4, PoolKey, SwapParams} from "../interfaces/IUniswapV4.sol";

/// @title Exact-input single-hop quotes on a Uniswap v4 PoolManager (testnet helper)
/// @notice Same call shape as Uniswap's V4Quoter.quoteExactInputSingle, so one client works with
///         this on testnet (where there is no official v4) and with Uniswap's quoter on mainnet.
///         Call it with eth_call: it runs the swap inside `unlock`, then reverts with the result,
///         so no state changes and no tokens are needed.
/// @dev    Mirrors UniV4SwapAdapter: hookless pools only, no price limit, and a quote that wouldn't
///         fill the whole input reverts with PartialFill (the real swap would revert too).
///         UNAUDITED; holds nothing and has no privileges.
contract V4MiniQuoter is IUnlockCallbackV4 {
    uint160 internal constant MIN_LIMIT = 4295128740;
    uint160 internal constant MAX_LIMIT = 1461446703485210103287273052203988822378723970341;

    struct QuoteExactSingleParams {
        PoolKey poolKey;
        bool zeroForOne;
        uint128 exactAmount;
        bytes hookData;
    }

    IPoolManagerV4 public immutable manager;

    error QuoteResult(uint256 amountOut);
    error NotManager();
    error HooksNotAllowed();
    error PartialFill();
    error NoOutput();
    error UnexpectedSuccess();

    constructor(IPoolManagerV4 manager_) {
        manager = manager_;
    }

    function quoteExactInputSingle(QuoteExactSingleParams memory p)
        external
        returns (uint256 amountOut, uint256 gasEstimate)
    {
        if (p.poolKey.hooks != address(0)) revert HooksNotAllowed();
        uint256 g = gasleft();
        try manager.unlock(abi.encode(p.poolKey, p.zeroForOne, p.exactAmount)) {
            revert UnexpectedSuccess();
        } catch (bytes memory reason) {
            if (reason.length != 36 || bytes4(reason) != QuoteResult.selector) {
                assembly ("memory-safe") {
                    revert(add(reason, 32), mload(reason))
                }
            }
            assembly ("memory-safe") {
                amountOut := mload(add(reason, 36))
            }
        }
        gasEstimate = g - gasleft();
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(manager)) revert NotManager();
        (PoolKey memory key, bool zeroForOne, uint128 amountIn) = abi.decode(data, (PoolKey, bool, uint128));
        int256 delta = manager.swap(
            key,
            SwapParams({
                zeroForOne: zeroForOne,
                amountSpecified: -int256(uint256(amountIn)),
                sqrtPriceLimitX96: zeroForOne ? MIN_LIMIT : MAX_LIMIT
            }),
            ""
        );
        int128 d0 = int128(delta >> 128);
        int128 d1 = int128(delta);
        (int128 dIn, int128 dOut) = zeroForOne ? (d0, d1) : (d1, d0);
        if (dIn >= 0 || uint256(int256(-dIn)) != amountIn) revert PartialFill();
        if (dOut <= 0) revert NoOutput();
        revert QuoteResult(uint256(int256(dOut)));
    }
}
