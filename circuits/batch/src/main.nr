//! Batch settlement: every open order of one batch (docs/BATCH.md) is filled at the batch's
//! price, refunded, or skipped, in one proof. The solver proves it after the batch closes; an
//! order's owner proves a refund-only settlement for its own order the same way.
//!
//! The Pool computes the price from public totals and the AMM trade, and passes it as a ratio per
//! side: a filled order selling `x` on side s receives floor(x * num[s] / den[s]) of the other
//! token. For the side with fills this ratio is exactly (what that side receives in total) /
//! (what it sold in total), so the outputs never sum to more than the Pool holds for them.
//!
//! Per slot (status is private, so fills and refunds look the same on-chain):
//!   fill    floor(x * num / den) >= min_out; output = P2(T_CM, out_partial, token_out, that);
//!           the fee is charged
//!   refund  with a price (den != 0): the order's limit fails at it; output = P2(T_CM,
//!           out_partial, token_in, x); the fee is charged (the solver did its job, the limit
//!           was out of reach)
//!           without a price (a cancel, or a refund after the batch closed): output = P2(T_CM,
//!           out_partial, token_in, x + fee); nothing is charged
//!   skip    output = 0; the order stays open in the Pool
//! `filled` sums amount_in over fills; `fees` sums the charged fees; both per side.
//!
//! Public inputs, checked by the Pool:
//!   token_a, token_b        — the batch's pair
//!   filled[2], fees[2]      — sums of amount_in and fee over filled orders, per side
//!   num[2], den[2]          — the price per side (den = 0: no price, refunds only)
//!   ext_hash                — keccak(chainId, pool, relayer, deadline) mod p
//!   orders[N]               — the batch's order commitments; 0 for empty or closed slots
//!   outputs[N]              — note commitments to append; 0 = skipped

use shorproof_lib::{note::complete_commitment, order::{MAX_AMOUNT, order_commitment}};

pub global N: u32 = 16;
global MAX_RATIO: u128 = 0x1000000000000000000000000000000; // 2^120, exclusive

fn main(
    token_a: pub Field,
    token_b: pub Field,
    filled: pub [u128; 2],
    fees: pub [u128; 2],
    num: pub [u128; 2],
    den: pub [u128; 2],
    ext_hash: pub Field,
    orders: pub [Field; N],
    outputs: pub [Field; N],
    // ---- private: each slot's opening and status (0 skip, 1 fill, 2 refund) ----
    out_partials: [Field; N],
    sides: [bool; N],
    amounts: [u128; N],
    min_outs: [u128; N],
    order_fees: [u128; N],
    status: [u8; N],
) {
    assert(ext_hash != 0, "ext_hash");
    assert(token_a != token_b, "same asset");
    // Keeps x * num and q * den + r far below p, so the Field equation below is an integer one.
    for s in 0..2 {
        assert((num[s] < MAX_RATIO) & (den[s] < MAX_RATIO), "ratio");
    }

    let mut sum_x: [Field; 2] = [0, 0];
    let mut sum_fee: [Field; 2] = [0, 0];
    for i in 0..N {
        let st = status[i];
        assert(st < 3, "status");
        let fill = st == 1;
        let side = sides[i];
        let k = side as u32;
        let (token_in, token_out) = if side { (token_b, token_a) } else { (token_a, token_b) };
        let x = amounts[i];
        let fee = order_fees[i];
        let limit = min_outs[i];

        if st == 0 {
            assert(outputs[i] == 0, "skipped output");
        } else {
            // A closed or empty slot is 0, which no opening hashes to: it can only be skipped.
            assert(order_commitment(out_partials[i], side, x, limit, fee) == orders[i], "order opening");
            // Guaranteed by circuits/order for every committed order; re-checked so this circuit
            // stands on its own.
            assert((x < MAX_AMOUNT) & (fee < MAX_AMOUNT), "order amounts");

            // q = floor(x * num / den): what this order gets at the batch's price.
            let n = num[k];
            let d = den[k];
            let prod = x as Field * n as Field;
            // Safety: q and r are constrained against prod right below whenever d != 0.
            let (q, r) = unsafe { div_floor(prod, d) };
            // Explicit 128-bit bounds: hint outputs are witness values a prover could replace.
            (q as Field).assert_max_bit_size::<128>();
            (r as Field).assert_max_bit_size::<128>();
            if d != 0 {
                assert(r < d, "remainder");
                assert(prod == q as Field * d as Field + r as Field, "quotient");
            }

            if fill {
                assert(d != 0, "no price");
                assert((q >= limit) & (q != 0), "limit");
                assert(complete_commitment(out_partials[i], token_out, q) == outputs[i], "fill output");
            } else {
                if d != 0 {
                    assert(q < limit, "refund of a fillable order");
                }
                let back = if d != 0 { x } else { x + fee };
                assert(complete_commitment(out_partials[i], token_in, back) == outputs[i], "refund output");
            }

            // Charged: every fill, and every refund priced against the batch.
            if fill {
                sum_x[k] += x as Field;
            }
            if den[k] != 0 {
                sum_fee[k] += fee as Field;
            }
        }
    }
    // N terms below 2^112 each: no wrap-around.
    for s in 0..2 {
        assert(sum_x[s] == filled[s] as Field, "filled total");
        assert(sum_fee[s] == fees[s] as Field, "fee total");
    }
}

/// Integer floor(prod / d) and prod mod d for prod < 2^232, d < 2^120 (0 if d = 0).
unconstrained fn div_floor(prod: Field, d: u128) -> (u128, u128) {
    if d == 0 {
        (0, 0)
    } else {
        let bits: [bool; 254] = prod.to_le_bits();
        let mut q: Field = 0;
        let mut r: u128 = 0;
        for j in 0..232 {
            r = r * 2 + bits[231 - j] as u128; // r < 2d < 2^121
            q = q * 2;
            if r >= d {
                r -= d;
                q += 1;
            }
        }
        // A quotient >= 2^128 is truncated here and then fails the "quotient" constraint.
        (q as u128, r)
    }
}

// ---------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------

global AMD: Field = 0x71178bac73cbeb415514eb542a8995b82669778d; // token_a
global TSLA: Field = 0xc9f9c86933092bbbfff3ccb4b105a4a94bf3bd4e; // token_b

pub struct Batch {
    pub filled: [u128; 2],
    pub fees: [u128; 2],
    pub num: [u128; 2],
    pub den: [u128; 2],
    pub orders: [Field; N],
    pub outputs: [Field; N],
    pub out_partials: [Field; N],
    pub sides: [bool; N],
    pub amounts: [u128; N],
    pub min_outs: [u128; N],
    pub order_fees: [u128; N],
    pub status: [u8; N],
}

fn empty() -> Batch {
    Batch {
        filled: [0, 0],
        fees: [0, 0],
        num: [0, 0],
        den: [0, 0],
        orders: [0; N],
        outputs: [0; N],
        out_partials: [0; N],
        sides: [false; N],
        amounts: [0; N],
        min_outs: [0; N],
        order_fees: [0; N],
        status: [0; N],
    }
}

fn place(mut b: Batch, i: u32, side: bool, x: u128, limit: u128, fee: u128) -> Batch {
    let partial = 0x1000 + i as Field; // stands in for P2(T_PNOTE, npk, rho, policy)
    b.out_partials[i] = partial;
    b.sides[i] = side;
    b.amounts[i] = x;
    b.min_outs[i] = limit;
    b.order_fees[i] = fee;
    b.orders[i] = order_commitment(partial, side, x, limit, fee);
    b
}

fn fill(mut b: Batch, i: u32, out: u128) -> Batch {
    let token_out = if b.sides[i] { AMD } else { TSLA };
    b.status[i] = 1;
    b.outputs[i] = complete_commitment(b.out_partials[i], token_out, out);
    b
}

fn refund(mut b: Batch, i: u32) -> Batch {
    let side = b.sides[i];
    let token_in = if side { TSLA } else { AMD };
    let priced = b.den[side as u32] != 0;
    let back = if priced { b.amounts[i] } else { b.amounts[i] + b.order_fees[i] };
    b.status[i] = 2;
    b.outputs[i] = complete_commitment(b.out_partials[i], token_in, back);
    b
}

fn run(b: Batch) {
    main(
        AMD,
        TSLA,
        b.filled,
        b.fees,
        b.num,
        b.den,
        0x42,
        b.orders,
        b.outputs,
        b.out_partials,
        b.sides,
        b.amounts,
        b.min_outs,
        b.order_fees,
        b.status,
    );
}

/// Five orders at 1 AMD = 0.5 TSLA. AMD sellers: 100 and 50; TSLA sellers: 30 (limit 60) and 20
/// (limit 60, can't be met); slot 4's owner never sent its opening. The 150 AMD sold vs 30 TSLA
/// leaves 90 AMD for the AMM, which returns 45 TSLA: AMD sellers share 30 + 45 = 75 TSLA, TSLA
/// sellers share 150 - 90 = 60 AMD.
fn mixed() -> Batch {
    let mut b = empty();
    b = place(b, 0, false, 100, 40, 1);
    b = place(b, 1, false, 50, 20, 1);
    b = place(b, 2, true, 30, 60, 1);
    b = place(b, 3, true, 20, 60, 1);
    b = place(b, 4, false, 7, 1, 0);
    b.filled = [150, 30];
    b.fees = [2, 2]; // slot 3's fee is charged: the batch had a price, its limit was out of reach
    b.num = [75, 60];
    b.den = [150, 30];
    b = fill(b, 0, 50);
    b = fill(b, 1, 25);
    b = fill(b, 2, 60);
    b = refund(b, 3); // 20 * 60 / 30 = 40 < 60: 20 TSLA back
    b
}

#[test]
fn settles_mixed_batch() {
    run(mixed());
}

#[test]
fn rounds_fills_down() {
    // 1 AMD = 1/3 TSLA: 100 * 1 / 3 = 33.33 -> 33.
    let mut b = empty();
    b = place(b, 0, false, 100, 33, 0);
    b.filled = [100, 0];
    b.num = [1, 0];
    b.den = [3, 0];
    run(fill(b, 0, 33));
}

#[test]
fn refund_only_after_close() {
    // The owner of slot 4 refunds its own order: no price, nothing else opened.
    let mut b = mixed();
    let o = b.orders;
    b = empty();
    b.orders = o;
    b = place(b, 4, false, 7, 1, 0);
    run(refund(b, 4));
}

#[test]
fn refund_without_price_needs_no_limit_check() {
    let b = place(empty(), 0, true, 30, 1, 2);
    run(refund(b, 0)); // a cancel returns amount + fee: 32 TSLA
}

#[test(should_fail_with = "limit")]
fn rejects_fill_below_limit() {
    let mut b = mixed();
    b = place(b, 1, false, 50, 26, 1); // 25 < 26
    run(fill(b, 1, 25));
}

#[test(should_fail_with = "refund of a fillable order")]
fn rejects_refunding_a_fillable_order() {
    let mut b = mixed();
    b.filled = [100, 30];
    // The solver drops slot 1 (limit met at the price) to the refund pile.
    run(refund(b, 1));
}

#[test(should_fail_with = "fill output")]
fn rejects_overpaying_a_fill() {
    run(fill(mixed(), 0, 51));
}

#[test(should_fail_with = "fill output")]
fn rejects_fill_to_another_note() {
    let mut b = mixed();
    b.outputs[0] = complete_commitment(0x9999, TSLA, 50);
    run(b);
}

#[test(should_fail_with = "refund output")]
fn rejects_priced_refund_returning_the_fee() {
    let mut b = mixed();
    b.outputs[3] = complete_commitment(b.out_partials[3], TSLA, 21);
    run(b);
}

#[test(should_fail_with = "refund output")]
fn rejects_cancel_keeping_the_fee() {
    let b = place(empty(), 0, true, 30, 1, 2);
    let mut b = refund(b, 0);
    b.outputs[0] = complete_commitment(b.out_partials[0], TSLA, 30);
    run(b);
}

#[test(should_fail_with = "fee total")]
fn rejects_charging_a_cancel() {
    let b = place(empty(), 0, true, 30, 1, 2);
    let mut b = refund(b, 0);
    b.fees = [0, 2];
    run(b);
}

#[test(should_fail_with = "refund output")]
fn rejects_refund_in_the_wrong_token() {
    let mut b = mixed();
    b.outputs[3] = complete_commitment(b.out_partials[3], AMD, 20);
    run(b);
}

#[test(should_fail_with = "filled total")]
fn rejects_understated_total() {
    let mut b = mixed();
    b.filled = [149, 30];
    run(b);
}

#[test(should_fail_with = "fee total")]
fn rejects_wrong_fee_total() {
    let mut b = mixed();
    b.fees = [2, 3];
    run(b);
}

#[test(should_fail_with = "no price")]
fn rejects_fill_without_price() {
    let mut b = place(empty(), 0, false, 100, 1, 0);
    b.filled = [100, 0];
    run(fill(b, 0, 1));
}

#[test(should_fail_with = "skipped output")]
fn rejects_output_for_a_skipped_slot() {
    let mut b = mixed();
    b.outputs[4] = 7;
    run(b);
}

#[test(should_fail_with = "order opening")]
fn rejects_opening_a_closed_slot() {
    let mut b = mixed();
    b.orders[0] = 0; // the Pool passes 0 for a slot that is already settled or refunded
    run(b);
}

#[test(should_fail_with = "order opening")]
fn rejects_changed_terms() {
    let mut b = mixed();
    b.min_outs[0] = 1;
    run(b);
}

#[test(should_fail_with = "ratio")]
fn rejects_huge_ratio() {
    let mut b = mixed();
    b.den[0] = 1 << 120;
    run(b);
}

#[test(should_fail_with = "status")]
fn rejects_unknown_status() {
    let mut b = mixed();
    b.status[0] = 3;
    run(b);
}
