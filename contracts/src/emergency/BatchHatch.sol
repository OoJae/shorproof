// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {Poseidon2} from "../hash/Poseidon2.sol";
import {IPoolEmergency} from "../interfaces/IPoolEmergency.sol";
import {IBatchOrders} from "../BatchPool.sol";
import {Hatch} from "./Hatch.sol";

/// @title Post-hatch exit for Pool v3: notes (as in Hatch) plus orders still in escrow
/// @notice An order that was open when the hatch triggered is in no note, so it is claimed from
///         its opening instead: the owner's key (sk, or the owner's sk for an agent order), the
///         output's rho and policy, and the order's terms. The contract rebuilds
///         out_partial = P2(T_PNOTE, npk(sk), rho, policy_hash) and
///         order = P2(T_ORDER, out_partial, side, amount_in, min_out, fee) exactly like
///         circuits/order, requires that the Pool still holds it open in that batch slot, and
///         records a claim for amount_in + fee of the side's input token. Commit, reveal and
///         pro-rata payout are the note rules: the same windows, keys, totals and `withdraw`.
///         An order's claim id has the top bit set, so it can never equal a note nullifier (< p).
/// @dev    UNAUDITED. Testnet only. After the trigger the Pool can't settle or refund, so the set
///         of open orders is frozen with the tree.
contract BatchHatch is Hatch {
    uint256 internal constant T_ORDER = 0x5350000d;
    uint256 internal constant ORDER_ID_FLAG = 1 << 255;

    struct OrderOpening {
        uint256 sk;
        uint256 ownerSk; // agent orders only (policyHash != 0)
        uint256 paramsHash; // agent orders only
        uint256 rho; // P2(T_SWAP_RHO, nk, nf_0, 1), nf_0 from the order's OrderPlaced event
        uint256 policyHash;
        address tokenA;
        address tokenB;
        bytes32 routeId;
        uint64 window;
        uint8 slot;
        bool side; // true: sells tokenB
        uint128 amountIn;
        uint128 minOut;
        uint128 fee;
    }

    error NotAnOpenOrder();

    constructor(IPoolEmergency pool_) Hatch(pool_) {}

    /// @notice Claim the escrow of open order `o` for `recipient` (see `reveal` for the commit rule).
    function revealOrder(OrderOpening calldata o, address recipient, bytes32 salt) external returns (uint256 id) {
        uint256 revealStart = _revealStart();
        if (recipient == address(0)) revert ZeroRecipient();
        address asset;
        uint256 value;
        (id, asset, value) = orderClaimOf(o);
        (bool listed,,,) = pool.assets(asset);
        if (!listed) revert AssetNotListed();
        _claim(id, o.policyHash == 0 ? o.sk : o.ownerSk, asset, value, recipient, salt, revealStart);
    }

    /// @notice The claim id, asset and value of open order `o`; reverts unless the Pool holds
    ///         exactly this order open in that slot.
    function orderClaimOf(OrderOpening calldata o) public view returns (uint256 id, address asset, uint256 value) {
        if (o.sk >= P || o.rho >= P || o.policyHash >= P) revert NotInField();
        if (o.amountIn == 0) revert ZeroValue();
        _checkPolicyOwner(o.policyHash, o.ownerSk, o.paramsHash);

        uint256 npk = Poseidon2.hash2(T_NPK, Poseidon2.hash2(T_AUTH, o.sk));
        uint256[] memory x = new uint256[](6);
        x[0] = T_ORDER;
        x[1] = Poseidon2.hash4(T_PNOTE, npk, o.rho, o.policyHash);
        x[2] = o.side ? 1 : 0;
        x[3] = o.amountIn;
        x[4] = o.minOut;
        x[5] = o.fee;
        uint256 cm = Poseidon2.hash(x);

        bytes32 key = keccak256(abi.encode(o.tokenA, o.tokenB, o.routeId, o.window));
        IBatchOrders orders = IBatchOrders(address(pool));
        if (!orders.orderOpen(key, o.slot) || orders.orderAt(key, o.slot) != cm) revert NotAnOpenOrder();

        id = uint256(keccak256(abi.encode(key, o.slot))) | ORDER_ID_FLAG;
        asset = o.side ? o.tokenB : o.tokenA;
        value = uint256(o.amountIn) + o.fee;
    }
}
