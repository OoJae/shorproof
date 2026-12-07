//! Batch orders (docs/BATCH.md).
//!
//!   order = P2(T_ORDER, out_partial, side, amount_in, min_out, fee)
//!   hint  = amount_in + min_out * 2^112 + P2(T_ORDER_HINT, nk, nf_0)
//!
//! An order escrows `amount_in + fee` of the side's input token inside the Pool. Only `order`
//! goes on-chain, so size, side and limit stay hidden. The solver learns the opening off-chain
//! and settles the whole batch with one proof (circuits/batch). The output note, whether a fill or
//! a refund, completes `out_partial`, which belongs to the order's owner.
//! `out_partial` is a hash of secrets (rho comes from nk), so `order` hides its small fields.
//! The hint lets the key holder (an owner restoring from the phrase, or revoking an agent) recover
//! amount_in and min_out. The fee follows from conservation; the side is the input notes' asset.

use crate::domains::{T_ORDER, T_ORDER_HINT};
use poseidon::poseidon2::Poseidon2;

/// Order amounts are < 2^112 (the Pool's accounted balances are uint112), so a refund of
/// amount_in + fee fits u128, products with a clearing ratio stay below p, and the hint packs both.
pub global MAX_AMOUNT: u128 = 0x10000000000000000000000000000; // 2^112, exclusive
pub global TWO_112: Field = 0x10000000000000000000000000000; // 2^112

pub fn order_commitment(out_partial: Field, side: bool, amount_in: u128, min_out: u128, fee: u128) -> Field {
    Poseidon2::hash(
        [T_ORDER, out_partial, side as Field, amount_in as Field, min_out as Field, fee as Field],
        6,
    )
}

pub fn order_hint_mask(nk: Field, nf0: Field) -> Field {
    Poseidon2::hash([T_ORDER_HINT, nk, nf0], 3)
}

pub fn order_hint(nk: Field, nf0: Field, amount_in: u128, min_out: u128) -> Field {
    amount_in as Field + min_out as Field * TWO_112 + order_hint_mask(nk, nf0)
}

#[test]
fn order_vectors() {
    // vectors/shorproof-v1.json "order" (vectors/gen_vectors.py).
    let sk = 0x1234;
    let nk = crate::keys::nullifier_key(sk);
    let nf0 = 0x0bad;
    let rho = crate::note::swap_rho(nk, nf0, 1);
    assert(rho == 0x06ba0ac8d5e05e5bd51ec80d84140305bee69507ab24827491058c6d3a7c67ce);
    let part = crate::note::partial_commitment(crate::keys::note_public_key(sk), rho, 0);
    assert(part == 0x252565124fd4da6d1129c951237cfc78650ad4cbdc14fae411efa5349b14d0ef);
    let x: u128 = 40000000000000000000;
    let lim: u128 = 38000000000000000000;
    let fee: u128 = 1000000000000000000;
    assert(order_commitment(part, true, x, lim, fee) == 0x26ad7a720d026b2f48d8c17bf9dede528ed895fd476583939d57cec11a007191);
    assert(order_hint(nk, nf0, x, lim) == 0x1b32499c1d0142d3d2b492487167dabca323f63ab66c0ec373d6f7641b5ec5ee);
}
