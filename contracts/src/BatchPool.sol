// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.30;

import {Pool} from "./Pool.sol";
import {VerifierRegistry} from "./verifiers/VerifierRegistry.sol";
import {IBatchAdapter, ISwapAdapter} from "./interfaces/ISwapAdapter.sol";
import {IERC20Minimal} from "./interfaces/IERC20Minimal.sol";

/// @notice What Hatch reads to pay out orders still open when the hatch triggers.
interface IBatchOrders {
    function orderAt(bytes32 batchKey, uint256 slot) external view returns (uint256);
    function orderOpen(bytes32 batchKey, uint256 slot) external view returns (bool);
}

/// @title Shorproof pool v3: Pool v2 plus sealed-size batch auctions (docs/BATCH.md)
/// @notice An order spends notes like a swap but keeps its side, size, limit and fee hidden: the
///         Pool stores a hash commitment and keeps the tokens (escrow is just note-backed balance
///         that is not in a note). After the batch's window closes, a solver who knows the
///         openings settles all of them with one proof:
///         - the two sides net against each other, and only the residual trades on the AMM;
///         - everyone gets the same price: the AMM's average price on that residual;
///         - each order is filled (at or above its limit), refunded (its limit is out of reach
///           at that price) or skipped (it stays open);
///         - only per-side totals are public, never a single order's size or side.
///         Anyone can settle refunds without a price at any time: that is how an owner cancels
///         an order or takes back one a solver skipped.
/// @dev    UNAUDITED. Testnet only. Shield, joinsplit, swaps and every emergency rule are Pool
///         v2's, unchanged. Escrowed orders don't move `accounted`; settlement charges the
///         outflow bucket for what leaves (the AMM residual and the fees) and the cap for what
///         comes back.
contract BatchPool is Pool, IBatchOrders {
    bytes32 public constant ORDER = "ORDER";
    bytes32 public constant BATCH = "BATCH";
    /// @notice Orders placed in [w * BATCH_WINDOW, (w + 1) * BATCH_WINDOW) join batch window w.
    uint256 public constant BATCH_WINDOW = 10 minutes;
    /// @notice The priced settlement must land within this long after the window closes.
    uint256 public constant SETTLE_PERIOD = 1 hours;
    /// @notice Orders per batch (circuits/batch N).
    uint256 public constant BATCH_SLOTS = 16;
    /// @notice Rounding allowance around the AMM's average price on the residual.
    uint256 public constant PRICE_TOLERANCE_BPS = 10;
    /// @notice Ceiling on the adapter's reported round-trip fee (a bad adapter can't widen more).
    uint256 public constant MAX_ROUND_TRIP_BPS = 200;
    /// @notice The AMM may return at most this much over the proven output (kept by the Pool).
    uint256 public constant MAX_SURPLUS_BPS = 50;
    uint256 internal constant MAX_AMOUNT = 1 << 112;

    /// @notice One order. Field order mirrors circuits/order public inputs.
    struct OrderTx {
        bytes proof;
        uint256 root;
        uint256[2] nullifiers;
        uint256 changeCommitment;
        uint256 changeHint;
        uint256 orderCommitment;
        uint256 orderHint; // amount_in + min_out * 2^112, padded with P2(T_ORDER_HINT, nk, nf_0)
        address tokenA; // tokenA < tokenB
        address tokenB;
        bytes route;
        uint32 epoch;
        uint256 ticket;
        uint64 deadline;
    }

    /// @notice One settlement of batch (tokenA, tokenB, route, window).
    ///         Priced (some filled[s] != 0): the solver's one settlement. `delta` of the AMM side
    ///         (`sellA` ? tokenA : tokenB) trades on the AMM for at least `ammOut`.
    ///         Unpriced (filled = 0): refunds without a fee, at any time; no AMM trade, no fees.
    struct BatchTx {
        bytes proof;
        address tokenA;
        address tokenB;
        bytes route;
        uint64 window;
        uint128[2] filled; // amount_in of filled orders, per side (0 = A sellers, 1 = B sellers)
        uint128[2] fees; // charged fees, per side, paid to `relayer`
        bool sellA;
        uint128 delta;
        uint128 ammOut;
        uint256[16] outputs; // per slot: the new note's commitment, 0 = skipped
        address relayer;
        uint64 deadline;
    }

    struct Batch {
        uint8 count; // slots used
        uint16 open; // bit i: slot i holds an unsettled order
        bool settled; // the priced settlement happened
    }

    /// @notice The clearing, as the batch circuit sees it: a filled order selling x on side s
    ///         receives floor(x * num[s] / den[s]). den[s] = 0: no price (refunds only).
    struct Clearing {
        uint256[2] num;
        uint256[2] den;
    }

    /// @notice What a wallet needs to follow its order: the change leaf (opened with changeHint),
    ///         the order's slot, and amounts recoverable from orderHint.
    struct OrderRecord {
        uint256[2] nullifiers;
        uint256 changeCommitment;
        uint256 changeHint;
        uint256 orderCommitment;
        uint256 orderHint;
        bytes32 routeId;
        uint64 window;
        uint256 slot;
        uint256 ticket;
    }

    /// @notice Outputs are appended in slot order from firstLeafIndex, skipping zeros. A wallet
    ///         rebuilds its output as a fill (floor(x * num / den) of the other token) or a refund
    ///         (x, or x + fee when den = 0, of its own token) and keeps whichever matches.
    struct SettleRecord {
        uint256[16] outputs;
        uint128[2] filled;
        uint128[2] fees;
        uint256[2] num;
        uint256[2] den;
        bool sellA;
        uint128 delta;
        uint128 ammOut;
        address relayer;
    }

    mapping(bytes32 batchKey => Batch) public batches;
    mapping(bytes32 batchKey => uint256[16]) internal _orders;

    event OrderPlaced(
        bytes32 indexed batchKey,
        uint256 indexed leafIndex,
        address indexed tokenA,
        address tokenB,
        OrderRecord order
    );
    event BatchSettled(bytes32 indexed batchKey, uint256 indexed firstLeafIndex, SettleRecord settlement);

    error BadPair();
    error BatchFull();
    error UnknownBatch();
    error BatchOpen();
    error SettleClosed();
    error NotRefundOnly();
    error BadClearing();
    error PriceNotUniform();
    error TooMuchSurplus();
    error SlotClosed();

    constructor(VerifierRegistry registry_, address canaries_, address hatch_, address owner_)
        Pool(registry_, canaries_, hatch_, owner_)
    {}

    function batchKey(address tokenA, address tokenB, bytes32 routeId, uint64 window)
        public
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(tokenA, tokenB, routeId, window));
    }

    function orderAt(bytes32 key, uint256 slot) external view returns (uint256) {
        return _orders[key][slot];
    }

    function orderOpen(bytes32 key, uint256 slot) public view returns (bool) {
        return slot < BATCH_SLOTS && batches[key].open & (1 << slot) != 0;
    }

    // ---------------------------------------------------------------- orders

    /// @notice Place a hidden order into the current window's batch for (tokenA, tokenB, route).
    ///         Nothing leaves the Pool: the inputs are spent, the change is appended and
    ///         `amount_in + fee` waits in escrow until the batch settles or the order is refunded.
    function placeOrder(OrderTx calldata o) external nonReentrant returns (bytes32 key, uint256 slot) {
        bytes32 routeId = _checkOrder(o);
        uint64 window = uint64(block.timestamp / BATCH_WINDOW);
        key = batchKey(o.tokenA, o.tokenB, routeId, window);
        Batch storage b = batches[key];
        slot = b.count;
        if (slot >= BATCH_SLOTS) revert BatchFull();
        if (!registry.verifier(ORDER).verify(o.proof, _orderPublicInputs(o, routeId))) revert InvalidProof();

        nullifierSpent[o.nullifiers[0]] = true;
        nullifierSpent[o.nullifiers[1]] = true;
        ticketUsed[o.ticket] = true;
        _orders[key][slot] = o.orderCommitment;
        b.count = uint8(slot + 1);
        b.open |= uint16(1 << slot);

        uint256 leaf = _insertLeaf(o.changeCommitment);
        _updateRoot();
        emit OrderPlaced(
            key,
            leaf,
            o.tokenA,
            o.tokenB,
            OrderRecord({
                nullifiers: o.nullifiers,
                changeCommitment: o.changeCommitment,
                changeHint: o.changeHint,
                orderCommitment: o.orderCommitment,
                orderHint: o.orderHint,
                routeId: routeId,
                window: window,
                slot: slot,
                ticket: o.ticket
            })
        );
    }

    function _checkOrder(OrderTx calldata o) private view returns (bytes32 routeId) {
        _requireLive();
        if (block.timestamp > o.deadline) revert Expired();
        if (o.epoch != block.timestamp / EPOCH) revert WrongEpoch();
        if (!isKnownRoot(o.root)) revert UnknownRoot();
        if (o.tokenA >= o.tokenB) revert BadPair();
        // The side is hidden, so either token may be the output: both must take deposits.
        if (!assets[o.tokenA].shieldEnabled || !assets[o.tokenB].shieldEnabled) revert ShieldDisabled();
        routeId = keccak256(o.route);
        if (!routeAllowed[routeId]) revert RouteNotAllowed();
        if (
            o.changeCommitment >= P || o.changeHint >= P || o.orderCommitment >= P || o.orderHint >= P
                || o.ticket >= P
        ) revert NotInField();
        if (o.orderCommitment == 0) revert NotInField(); // 0 marks a closed slot
        for (uint256 i; i < 2; ++i) {
            if (o.nullifiers[i] >= P) revert NotInField();
            if (nullifierSpent[o.nullifiers[i]]) revert NullifierAlreadySpent();
        }
        if (ticketUsed[o.ticket]) revert TicketUsed();
    }

    function _orderPublicInputs(OrderTx calldata o, bytes32 routeId) private view returns (bytes32[] memory pi) {
        pi = new bytes32[](13);
        pi[0] = bytes32(o.root);
        pi[1] = bytes32(o.nullifiers[0]);
        pi[2] = bytes32(o.nullifiers[1]);
        pi[3] = bytes32(o.changeCommitment);
        pi[4] = bytes32(o.changeHint);
        pi[5] = bytes32(o.orderCommitment);
        pi[6] = bytes32(o.orderHint);
        pi[7] = bytes32(uint256(uint160(o.tokenA)));
        pi[8] = bytes32(uint256(uint160(o.tokenB)));
        pi[9] = bytes32(uint256(routeId) % P);
        pi[10] = bytes32(uint256(o.epoch));
        pi[11] = bytes32(o.ticket);
        pi[12] = bytes32(swapExtHash(address(0), o.deadline));
    }

    // ---------------------------------------------------------------- settlement

    /// @notice Settle a batch: priced once by the solver within SETTLE_PERIOD after the window
    ///         closes, or unpriced (refunds only) by anyone at any time.
    function settle(BatchTx calldata t) external nonReentrant {
        _requireLive();
        if (block.timestamp > t.deadline) revert Expired();
        bytes32 routeId = keccak256(t.route);
        bytes32 key = batchKey(t.tokenA, t.tokenB, routeId, t.window);
        Batch memory b = batches[key];
        if (b.count == 0) revert UnknownBatch();
        for (uint256 i; i < BATCH_SLOTS; ++i) {
            if (t.outputs[i] >= P) revert NotInField();
        }

        Clearing memory c;
        bool priced = t.filled[0] != 0 || t.filled[1] != 0;
        if (priced) {
            uint256 closesAt = (uint256(t.window) + 1) * BATCH_WINDOW;
            if (block.timestamp < closesAt) revert BatchOpen();
            if (b.settled || block.timestamp >= closesAt + SETTLE_PERIOD) revert SettleClosed();
            if (!routeAllowed[routeId]) revert RouteNotAllowed();
            batches[key].settled = true;
            c = _clearing(t);
            // What leaves the Pool, before the costly verify (fail cheap): the residual and the
            // fees on the AMM side, the fees on the other.
            (address amm, address other, uint256 hi) =
                t.sellA ? (t.tokenA, t.tokenB, 0) : (t.tokenB, t.tokenA, 1);
            _consumeOutflow(amm, uint256(t.delta) + t.fees[hi]);
            if (t.fees[1 - hi] != 0) _consumeOutflow(other, t.fees[1 - hi]);
            if (t.relayer == address(0) && (t.fees[0] != 0 || t.fees[1] != 0)) revert ZeroRelayer();
        } else if (t.fees[0] != 0 || t.fees[1] != 0 || t.delta != 0 || t.ammOut != 0) {
            revert NotRefundOnly();
        }

        if (!registry.verifier(BATCH).verify(t.proof, _batchPublicInputs(t, key, b.open, c))) {
            revert InvalidProof();
        }

        if (t.delta != 0) _tradeResidual(t);
        _appendOutputs(t, key, b.open, c);
        if (t.fees[0] != 0) _safeTransfer(t.tokenA, t.relayer, t.fees[0]);
        if (t.fees[1] != 0) _safeTransfer(t.tokenB, t.relayer, t.fees[1]);
    }

    /// @dev The priced clearing. The AMM side (h) must have fills; `delta` of it trades for
    ///      `ammOut` of the other side (l). Then h-sellers share filled[l] + ammOut of token l and
    ///      l-sellers share filled[h] - delta of token h: exact conservation, one price for both.
    ///      That price is anchored to the AMM's average price on the residual, q = ammOut / delta,
    ///      through E = filled[l] * delta - ammOut * (filled[h] - delta):
    ///      - E < 0 favours l-sellers: h-sellers must still get q, give or take PRICE_TOLERANCE_BPS
    ///        (relative deviation -E / (ammOut * filled[h]));
    ///      - E > 0 favours h-sellers: l-sellers may get up to the AMM's round-trip fee less than
    ///        1 / q (relative deviation E / (delta * filled[l])). Their own AMM trade would pay that
    ///        fee twice over q, so they still do no worse; and a batch whose ratio already lies
    ///        inside the AMM's spread settles with a tiny residual instead of not at all.
    ///      delta = 0 is refused: with no AMM trade nothing anchors the price.
    function _clearing(BatchTx calldata t) private view returns (Clearing memory c) {
        uint256 hi = t.sellA ? 0 : 1;
        uint256 xh = t.filled[hi];
        uint256 xl = t.filled[1 - hi];
        uint256 delta = t.delta;
        uint256 out = t.ammOut;
        if (
            xh >= MAX_AMOUNT || xl >= MAX_AMOUNT || t.fees[0] >= MAX_AMOUNT || t.fees[1] >= MAX_AMOUNT
                || delta >= MAX_AMOUNT || out >= MAX_AMOUNT
        ) revert BadClearing();
        if (xh == 0 || delta == 0 || delta > xh || out == 0) revert BadClearing();
        if (xl == 0 && delta != xh) revert BadClearing(); // one-sided: everything goes to the AMM

        uint256 rh = xh - delta; // token h, shared by l-sellers
        uint256 rl = xl + out; // token l, shared by h-sellers
        uint256 a = xl * delta;
        uint256 b = out * rh;
        if (a >= b) {
            uint256 spread = IBatchAdapter(address(registry.verifier(SWAP_ADAPTER))).roundTripFeeBps(t.route);
            if (spread > MAX_ROUND_TRIP_BPS) spread = MAX_ROUND_TRIP_BPS;
            if ((a - b) * 10_000 > delta * xl * (PRICE_TOLERANCE_BPS + spread)) revert PriceNotUniform();
        } else if ((b - a) * 10_000 > out * xh * PRICE_TOLERANCE_BPS) {
            revert PriceNotUniform();
        }

        c.num[hi] = rl;
        c.den[hi] = xh;
        // l-sellers: their own ratio, or (with no l fills) the inverse of h's, to test refunds.
        (c.num[1 - hi], c.den[1 - hi]) = xl != 0 ? (rh, xl) : (xh, rl);
    }

    /// @dev Send exactly delta to the adapter, require at least ammOut back (and not more than
    ///      MAX_SURPLUS_BPS over: the excess stays in the Pool, unaccounted), and count ammOut
    ///      into the output token's accounted balance under its cap.
    function _tradeResidual(BatchTx calldata t) private {
        (address tokenIn, address tokenOut) = t.sellA ? (t.tokenA, t.tokenB) : (t.tokenB, t.tokenA);
        address adapter = address(registry.verifier(SWAP_ADAPTER));
        uint256 inBefore = IERC20Minimal(tokenIn).balanceOf(address(this));
        uint256 outBefore = IERC20Minimal(tokenOut).balanceOf(address(this));
        _safeTransfer(tokenIn, adapter, t.delta);
        ISwapAdapter(adapter).swap(tokenIn, tokenOut, t.delta, t.route);
        if (IERC20Minimal(tokenIn).balanceOf(address(this)) != inBefore - t.delta) revert AdapterMisbehaved();
        uint256 got = IERC20Minimal(tokenOut).balanceOf(address(this)) - outBefore;
        if (got < t.ammOut) revert InsufficientOutput();
        if (got * 10_000 > uint256(t.ammOut) * (10_000 + MAX_SURPLUS_BPS)) revert TooMuchSurplus();
        uint256 acc = uint256(assets[tokenOut].accounted) + t.ammOut;
        if (acc > assets[tokenOut].cap || acc > type(uint112).max) revert CapExceeded();
        assets[tokenOut].accounted = uint112(acc);
    }

    /// @dev Closed slots go to the proof as 0, which no opening matches, so the circuit forces
    ///      them to be skipped: no order settles twice.
    function _batchPublicInputs(BatchTx calldata t, bytes32 key, uint16 open, Clearing memory c)
        private
        view
        returns (bytes32[] memory pi)
    {
        pi = new bytes32[](11 + 2 * BATCH_SLOTS);
        pi[0] = bytes32(uint256(uint160(t.tokenA)));
        pi[1] = bytes32(uint256(uint160(t.tokenB)));
        pi[2] = bytes32(uint256(t.filled[0]));
        pi[3] = bytes32(uint256(t.filled[1]));
        pi[4] = bytes32(uint256(t.fees[0]));
        pi[5] = bytes32(uint256(t.fees[1]));
        pi[6] = bytes32(c.num[0]);
        pi[7] = bytes32(c.num[1]);
        pi[8] = bytes32(c.den[0]);
        pi[9] = bytes32(c.den[1]);
        pi[10] = bytes32(swapExtHash(t.relayer, t.deadline));
        uint256[16] storage orders = _orders[key];
        for (uint256 i; i < BATCH_SLOTS; ++i) {
            pi[11 + i] = open & (1 << i) != 0 ? bytes32(orders[i]) : bytes32(0);
            pi[11 + BATCH_SLOTS + i] = bytes32(t.outputs[i]);
        }
    }

    function _appendOutputs(BatchTx calldata t, bytes32 key, uint16 open, Clearing memory c) private {
        uint256 first = nextLeafIndex;
        bool any;
        for (uint256 i; i < BATCH_SLOTS; ++i) {
            uint256 cm = t.outputs[i];
            if (cm == 0) continue;
            // The proof already forces this (closed slots go in as 0); checked again so that no
            // verifier, however broken, can settle an order twice.
            if (open & (1 << i) == 0) revert SlotClosed();
            open &= ~uint16(1 << i);
            _insertLeaf(cm);
            any = true;
        }
        if (any) _updateRoot();
        batches[key].open = open;
        emit BatchSettled(
            key,
            first,
            SettleRecord({
                outputs: t.outputs,
                filled: t.filled,
                fees: t.fees,
                num: c.num,
                den: c.den,
                sellA: t.sellA,
                delta: t.delta,
                ammOut: t.ammOut,
                relayer: t.relayer
            })
        );
    }
}
