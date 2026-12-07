//! Batch order: spend up to 2 notes, keep the change as a note, and escrow `amount_in + fee` of
//! one side of a pair inside the Pool as a hidden order (docs/BATCH.md). The Pool stores only the
//! order commitment; the solver settles the batch later with circuits/batch.
//!
//! This is the swap circuit with the trade hidden: side, amount_in, min_out and fee are private.
//! Owner notes and agent notes use this one circuit, and agent policies are enforced exactly as
//! for swaps (same assets, max_in, max_fee, routes, expiry and the same epoch tickets).
//!
//! Public inputs, checked by the Pool:
//!   root, nullifiers        — known root; unspent, then spent
//!   change_commitment       — appended
//!   change_hint             — change_value + P2(T_SWAP_HINT, nk, nf_0), as in swaps
//!   commitment              — P2(T_ORDER, out_partial, side, amount_in, min_out, fee); stored
//!   hint                    — amount_in + min_out * 2^112 + P2(T_ORDER_HINT, nk, nf_0)
//!   token_a, token_b        — the batch's pair (the Pool requires token_a < token_b)
//!   route                   — keccak256(route bytes) mod p, allowlisted by the Pool
//!   epoch, ticket           — current day; ticket unused, then used (shared with swaps)
//!   ext_hash                — keccak(chainId, pool, relayer, deadline) mod p

use shorproof_lib::{
    keys,
    merkle,
    note::{Note, nullifier, partial_commitment, swap_hint_mask, swap_rho},
    order::{MAX_AMOUNT, order_commitment, order_hint},
    policy::{epoch_ticket, Policy, policy_hash},
};

pub global DEPTH: u32 = 32;

fn main(
    root: pub Field,
    nullifiers: pub [Field; 2],
    change_commitment: pub Field,
    change_hint: pub Field,
    commitment: pub Field,
    hint: pub Field,
    token_a: pub Field,
    token_b: pub Field,
    route: pub Field,
    epoch: pub u32,
    ticket: pub Field,
    ext_hash: pub Field,
    // ---- private ----
    sk: Field,
    in_values: [u128; 2],
    in_rhos: [Field; 2],
    in_positions: [u32; 2],
    in_paths: [[Field; DEPTH]; 2],
    note_policy: Field,
    change_value: u128,
    side: bool, // false: sell token_a for token_b; true: sell token_b for token_a
    amount_in: u128,
    min_out: u128,
    fee: u128,
    ticket_k: Field,
    owner_npk: Field,
    policy: Policy,
    policy_slots: [u32; 3],
) {
    assert(ext_hash != 0, "ext_hash");
    assert(token_a != token_b, "same asset");
    let (asset_in, asset_out) = if side { (token_b, token_a) } else { (token_a, token_b) };

    // Below 2^112: refunds (amount_in + fee) fit u128, and the batch's clearing products stay < p.
    assert((amount_in != 0) & (amount_in < MAX_AMOUNT), "amount_in");
    assert((min_out != 0) & (min_out < MAX_AMOUNT), "min_out");
    assert(fee < MAX_AMOUNT, "fee");

    let npk = keys::note_public_key(sk);
    let nk = keys::nullifier_key(sk);

    let mut total_in: Field = 0;
    for i in 0..2 {
        let n = Note { npk, asset: asset_in, value: in_values[i], rho: in_rhos[i], policy_hash: note_policy };
        let cm = n.commitment();
        if in_values[i] != 0 {
            assert(merkle::compute_root(cm, in_positions[i], in_paths[i]) == root, "membership");
        }
        assert(nullifier(nk, cm, in_positions[i]) == nullifiers[i], "nullifier");
        total_in += in_values[i] as Field;
    }
    assert(nullifiers[0] != nullifiers[1], "duplicate input");

    // Change and the order's eventual output stay with this key and this policy, with randomness
    // fixed by nk and nf_0 (the same derivation as a swap's two outputs).
    let change = Note {
        npk,
        asset: asset_in,
        value: change_value,
        rho: swap_rho(nk, nullifiers[0], 0),
        policy_hash: note_policy,
    };
    assert(change.commitment() == change_commitment, "change commitment");
    assert(change_value as Field + swap_hint_mask(nk, nullifiers[0]) == change_hint, "change hint");

    let out_partial = partial_commitment(npk, swap_rho(nk, nullifiers[0], 1), note_policy);
    assert(
        order_commitment(out_partial, side, amount_in, min_out, fee) == commitment,
        "order commitment",
    );
    assert(order_hint(nk, nullifiers[0], amount_in, min_out) == hint, "order hint");

    // Conservation. Four u128 terms: no field wrap-around.
    assert(total_in == change_value as Field + amount_in as Field + fee as Field, "conservation");

    assert(epoch_ticket(nk, epoch, ticket_k) == ticket, "epoch ticket");

    if note_policy != 0 {
        assert(policy_hash(owner_npk, policy.params_hash()) == note_policy, "policy hash");
        policy.check_swap(asset_in, asset_out, amount_in, fee, route, epoch, ticket_k, policy_slots);
    }
}

// ---------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------

// token_a < token_b, as the Pool requires.
global AMD: Field = 0x71178bac73cbeb415514eb542a8995b82669778d;
global TSLA: Field = 0xc9f9c86933092bbbfff3ccb4b105a4a94bf3bd4e;
global ROUTE: Field = 0x1234567;
global EPOCH: u32 = 20429;

pub struct Fx {
    pub root: Field,
    pub nullifiers: [Field; 2],
    pub change_commitment: Field,
    pub change_hint: Field,
    pub order_commitment: Field,
    pub order_hint: Field,
    pub route: Field,
    pub epoch: u32,
    pub ticket: Field,
    pub sk: Field,
    pub in_values: [u128; 2],
    pub in_rhos: [Field; 2],
    pub in_positions: [u32; 2],
    pub in_paths: [[Field; DEPTH]; 2],
    pub note_policy: Field,
    pub change_value: u128,
    pub side: bool,
    pub amount_in: u128,
    pub min_out: u128,
    pub fee: u128,
    pub ticket_k: Field,
    pub owner_npk: Field,
    pub policy: Policy,
    pub slots: [u32; 3],
}

fn agent_policy() -> Policy {
    let mut p = Policy::empty();
    p.assets = [TSLA, AMD, 0, 0];
    p.max_in = [50, 50, 0, 0];
    p.max_fee = [2, 2, 0, 0];
    p.routes = [ROUTE, 0, 0, 0];
    p.expiry_epoch = EPOCH + 30;
    p.tickets_per_epoch = 5;
    p
}

/// One 100-TSLA note at leaf 0; order: sell 40 TSLA (side = true) for at least 38 AMD, fee 1,
/// change 59.
fn fixture(owner_sk: Field, agent: bool) -> Fx {
    let sk = if agent { 0x7777 } else { owner_sk };
    let owner_npk = keys::note_public_key(owner_sk);
    let policy = if agent { agent_policy() } else { Policy::empty() };
    let note_policy = if agent { policy_hash(owner_npk, policy.params_hash()) } else { 0 };
    let npk = keys::note_public_key(sk);
    let nk = keys::nullifier_key(sk);
    let zeros: [Field; DEPTH] = merkle::zero_hashes();

    let n0 = Note { npk, asset: TSLA, value: 100, rho: 0xaa, policy_hash: note_policy };
    let n1 = Note { npk, asset: TSLA, value: 0, rho: 0xbb, policy_hash: note_policy };
    let root = merkle::compute_root(n0.commitment(), 0, zeros);
    let nf0 = nullifier(nk, n0.commitment(), 0);
    let nf1 = nullifier(nk, n1.commitment(), 1);
    let change = Note { npk, asset: TSLA, value: 59, rho: swap_rho(nk, nf0, 0), policy_hash: note_policy };
    let out_partial = partial_commitment(npk, swap_rho(nk, nf0, 1), note_policy);
    let k = if agent { 2 } else { 0xdeadbeefcafe };

    Fx {
        root,
        nullifiers: [nf0, nf1],
        change_commitment: change.commitment(),
        change_hint: 59 + swap_hint_mask(nk, nf0),
        order_commitment: order_commitment(out_partial, true, 40, 38, 1),
        order_hint: order_hint(nk, nf0, 40, 38),
        route: ROUTE,
        epoch: EPOCH,
        ticket: epoch_ticket(nk, EPOCH, k),
        sk,
        in_values: [100, 0],
        in_rhos: [0xaa, 0xbb],
        in_positions: [0, 1],
        in_paths: [zeros, zeros],
        note_policy,
        change_value: 59,
        side: true,
        amount_in: 40,
        min_out: 38,
        fee: 1,
        ticket_k: k,
        owner_npk,
        policy,
        slots: [0, 1, 0],
    }
}

fn run(f: Fx) {
    main(
        f.root,
        f.nullifiers,
        f.change_commitment,
        f.change_hint,
        f.order_commitment,
        f.order_hint,
        AMD,
        TSLA,
        f.route,
        f.epoch,
        f.ticket,
        0x42,
        f.sk,
        f.in_values,
        f.in_rhos,
        f.in_positions,
        f.in_paths,
        f.note_policy,
        f.change_value,
        f.side,
        f.amount_in,
        f.min_out,
        f.fee,
        f.ticket_k,
        f.owner_npk,
        f.policy,
        f.slots,
    );
}

/// Re-derives the commitment and hint after changing the order's private fields.
fn reorder(mut f: Fx, amount_in: u128, min_out: u128, fee: u128) -> Fx {
    let npk = keys::note_public_key(f.sk);
    let nk = keys::nullifier_key(f.sk);
    let nf0 = f.nullifiers[0];
    let out_partial = partial_commitment(npk, swap_rho(nk, nf0, 1), f.note_policy);
    f.amount_in = amount_in;
    f.min_out = min_out;
    f.fee = fee;
    f.order_commitment = order_commitment(out_partial, f.side, amount_in, min_out, fee);
    f.order_hint = order_hint(nk, nf0, amount_in, min_out);
    let change = 100 - amount_in - fee;
    f.change_value = change;
    f.change_commitment = Note { npk, asset: TSLA, value: change, rho: swap_rho(nk, nf0, 0), policy_hash: f.note_policy }.commitment();
    f.change_hint = change as Field + swap_hint_mask(nk, nf0);
    f
}

#[test]
fn owner_order() {
    run(fixture(0x1234, false));
}

#[test]
fn agent_order_within_policy() {
    run(fixture(0x1234, true));
}

#[test]
fn hint_opens_with_nk() {
    // What a wallet restoring from its phrase does: subtract the pad, split the two amounts.
    let f = fixture(0x1234, false);
    let nk = keys::nullifier_key(f.sk);
    let packed = f.order_hint - shorproof_lib::order::order_hint_mask(nk, f.nullifiers[0]);
    let bytes: [u8; 32] = packed.to_be_bytes();
    let mut lo: Field = 0;
    let mut hi: Field = 0;
    for i in 0..32 {
        // bytes 18..32 hold the low 112 bits (14 bytes), 4..18 the next 112
        if i >= 18 {
            lo = lo * 256 + bytes[i] as Field;
        } else if i >= 4 {
            hi = hi * 256 + bytes[i] as Field;
        }
    }
    assert(lo == 40);
    assert(hi == 38);
}

#[test(should_fail_with = "conservation")]
fn rejects_inflation() {
    let mut f = fixture(0x1234, false);
    f.change_value = 60;
    let npk = keys::note_public_key(f.sk);
    let nk = keys::nullifier_key(f.sk);
    f.change_commitment = Note { npk, asset: TSLA, value: 60, rho: swap_rho(nk, f.nullifiers[0], 0), policy_hash: 0 }.commitment();
    f.change_hint = 60 + swap_hint_mask(nk, f.nullifiers[0]);
    run(f);
}

#[test(should_fail_with = "order commitment")]
fn rejects_commitment_to_other_terms() {
    let mut f = fixture(0x1234, false);
    // The solver would settle what the commitment says: it must be the escrowed terms.
    f.min_out = 1;
    f.order_hint = order_hint(keys::nullifier_key(f.sk), f.nullifiers[0], 40, 1);
    run(f);
}

#[test(should_fail_with = "order commitment")]
fn rejects_output_to_another_key() {
    let mut f = fixture(0x1234, false);
    let other = keys::note_public_key(0x9999);
    let nk = keys::nullifier_key(f.sk);
    let stolen = partial_commitment(other, swap_rho(nk, f.nullifiers[0], 1), 0);
    f.order_commitment = order_commitment(stolen, true, 40, 38, 1);
    run(f);
}

#[test(should_fail_with = "order commitment")]
fn rejects_agent_output_dropping_policy() {
    let mut f = fixture(0x1234, true);
    let npk = keys::note_public_key(f.sk);
    let nk = keys::nullifier_key(f.sk);
    let free = partial_commitment(npk, swap_rho(nk, f.nullifiers[0], 1), 0);
    f.order_commitment = order_commitment(free, true, 40, 38, 1);
    run(f);
}

#[test(should_fail_with = "order hint")]
fn rejects_wrong_hint() {
    let mut f = fixture(0x1234, false);
    f.order_hint += 1;
    run(f);
}

#[test(should_fail_with = "membership")]
fn rejects_side_that_isnt_the_notes_asset() {
    let mut f = fixture(0x1234, false);
    f.side = false; // claims to sell AMD with a TSLA note
    run(f);
}

#[test(should_fail_with = "amount_in")]
fn rejects_zero_amount() {
    run(reorder(fixture(0x1234, false), 0, 38, 1));
}

#[test(should_fail_with = "min_out")]
fn rejects_zero_limit() {
    run(reorder(fixture(0x1234, false), 40, 0, 1));
}

#[test(should_fail_with = "amount_in")]
fn rejects_amount_at_2_112() {
    let mut f = fixture(0x1234, false);
    f.amount_in = 1 << 112;
    run(f);
}

#[test(should_fail_with = "fee")]
fn rejects_fee_at_2_112() {
    let mut f = fixture(0x1234, false);
    f.fee = 1 << 112;
    run(f);
}

#[test(should_fail_with = "epoch ticket")]
fn rejects_wrong_ticket() {
    let mut f = fixture(0x1234, false);
    f.ticket = f.ticket + 1;
    run(f);
}

#[test(should_fail_with = "policy max_in")]
fn rejects_agent_over_max_in() {
    run(reorder(fixture(0x1234, true), 51, 38, 1));
}

#[test(should_fail_with = "policy max_fee")]
fn rejects_agent_over_max_fee() {
    run(reorder(fixture(0x1234, true), 40, 38, 3));
}

#[test(should_fail_with = "policy route")]
fn rejects_agent_route_outside_policy() {
    let mut f = fixture(0x1234, true);
    f.route = 0x7654321;
    run(f);
}

#[test(should_fail_with = "policy tickets")]
fn rejects_agent_ticket_over_quota() {
    let mut f = fixture(0x1234, true);
    f.ticket_k = 5;
    f.ticket = epoch_ticket(keys::nullifier_key(f.sk), EPOCH, 5);
    run(f);
}

#[test]
fn print_owner_fixture() {
    let f = fixture(0x1234, false);
    println(f.root);
    println(f.nullifiers);
    println(f.change_commitment);
    println(f.change_hint);
    println(f.order_commitment);
    println(f.order_hint);
    println(f.ticket);
}
