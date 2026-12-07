//! Swap: spend up to 2 notes of `asset_in`, send `amount_in` (+ a relayer `fee`) out through an
//! allowlisted Uniswap v4 route, keep the change as a note, and receive `asset_out` as a note the
//! Pool completes on-chain from `out_partial` and the measured `amount_out` (docs/SWAP.md).
//!
//! Owner notes (policy_hash = 0) and agent notes (policy_hash != 0) use this one circuit, so the
//! chain can't tell them apart. For agent notes the hidden policy is enforced here.
//!
//! Public inputs, checked by the Pool:
//!   root, nullifiers        — known root; unspent, then spent
//!   change_commitment       — appended
//!   change_hint             — change_value + P2(T_SWAP_HINT, nk, nf_0): lets the key holder (an
//!                             owner revoking its agent) open the change without knowing the inputs
//!   out_partial             — completed on-chain: cm = P2(T_CM, out_partial, asset_out, amount_out)
//!   asset_in, asset_out     — listed; different
//!   amount_in, fee          — moved out (outflow-limited); fee to the relayer
//!   min_amount_out          — the Pool requires amount_out >= min_amount_out (bound here only)
//!   route                   — keccak256(route bytes) mod p, allowlisted by the Pool
//!   epoch, ticket           — current day; ticket unused, then used
//!   ext_hash                — keccak(chainId, pool, relayer, deadline) mod p

use shorproof_lib::{
    keys,
    merkle,
    note::{Note, nullifier, partial_commitment, swap_hint_mask, swap_rho},
    policy::{epoch_ticket, Policy, policy_hash},
};

pub global DEPTH: u32 = 32;

fn main(
    root: pub Field,
    nullifiers: pub [Field; 2],
    change_commitment: pub Field,
    change_hint: pub Field,
    out_partial: pub Field,
    asset_in: pub Field,
    asset_out: pub Field,
    amount_in: pub u128,
    min_amount_out: pub u128,
    fee: pub u128,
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
    ticket_k: Field,
    owner_npk: Field,
    policy: Policy,
    policy_slots: [u32; 3],
) {
    assert(ext_hash != 0, "ext_hash");
    assert(asset_in != asset_out, "same asset");
    let _ = min_amount_out; // enforced by the Pool against the measured output; bound by the proof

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

    // Outputs stay with this key and this policy; their randomness is fixed by nk and nf_0.
    let change = Note {
        npk,
        asset: asset_in,
        value: change_value,
        rho: swap_rho(nk, nullifiers[0], 0),
        policy_hash: note_policy,
    };
    assert(change.commitment() == change_commitment, "change commitment");
    assert(change_value as Field + swap_hint_mask(nk, nullifiers[0]) == change_hint, "change hint");
    assert(partial_commitment(npk, swap_rho(nk, nullifiers[0], 1), note_policy) == out_partial, "out partial");

    // Conservation. Five u128 terms at most: no field wrap-around.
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

global TSLA: Field = 0xc9f9c86933092bbbfff3ccb4b105a4a94bf3bd4e;
global AMD: Field = 0x71178bac73cbeb415514eb542a8995b82669778d;
global ROUTE: Field = 0x1234567;
global EPOCH: u32 = 20429;

struct Fx {
    root: Field,
    nullifiers: [Field; 2],
    change_commitment: Field,
    change_hint: Field,
    out_partial: Field,
    asset_in: Field,
    asset_out: Field,
    amount_in: u128,
    fee: u128,
    route: Field,
    epoch: u32,
    ticket: Field,
    sk: Field,
    in_values: [u128; 2],
    in_rhos: [Field; 2],
    in_positions: [u32; 2],
    in_paths: [[Field; DEPTH]; 2],
    note_policy: Field,
    change_value: u128,
    ticket_k: Field,
    owner_npk: Field,
    policy: Policy,
    slots: [u32; 3],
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

/// One 100-TSLA note at leaf 0; swap 40 (+ fee 1) into AMD, keep 59 as change.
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
    let k = if agent { 2 } else { 0xdeadbeefcafe };

    Fx {
        root,
        nullifiers: [nf0, nf1],
        change_commitment: change.commitment(),
        change_hint: 59 + swap_hint_mask(nk, nf0),
        out_partial: partial_commitment(npk, swap_rho(nk, nf0, 1), note_policy),
        asset_in: TSLA,
        asset_out: AMD,
        amount_in: 40,
        fee: 1,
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
        f.out_partial,
        f.asset_in,
        f.asset_out,
        f.amount_in,
        38,
        f.fee,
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
        f.ticket_k,
        f.owner_npk,
        f.policy,
        f.slots,
    );
}

/// Sets the change value and everything that commits to it.
fn with_change(mut f: Fx, value: u128) -> Fx {
    let npk = keys::note_public_key(f.sk);
    let nk = keys::nullifier_key(f.sk);
    f.change_value = value;
    f.change_commitment = Note { npk, asset: f.asset_in, value, rho: swap_rho(nk, f.nullifiers[0], 0), policy_hash: f.note_policy }.commitment();
    f.change_hint = value as Field + swap_hint_mask(nk, f.nullifiers[0]);
    f
}

#[test]
fn owner_swap() {
    run(fixture(0x1234, false));
}

#[test]
fn agent_swap_within_policy() {
    run(fixture(0x1234, true));
}

#[test]
fn print_agent_fixture() {
    let f = fixture(0x1234, true);
    println(f.root);
    println(f.nullifiers);
    println(f.change_commitment);
    println(f.change_hint);
    println(f.out_partial);
    println(f.ticket);
    println(f.note_policy);
}

#[test(should_fail_with = "conservation")]
fn rejects_inflation() {
    let mut f = fixture(0x1234, false);
    f.amount_in = 41; // 100 != 59 + 41 + 1
    run(f);
}

#[test(should_fail_with = "membership")]
fn rejects_wrong_key() {
    let mut f = fixture(0x1234, false);
    f.sk = 0x1235;
    run(f);
}

#[test(should_fail_with = "change commitment")]
fn rejects_change_with_chosen_randomness() {
    let mut f = fixture(0x1234, false);
    let npk = keys::note_public_key(f.sk);
    // A change note whose rho isn't the derived one can't be committed.
    f.change_commitment = Note { npk, asset: TSLA, value: 59, rho: 0x99, policy_hash: 0 }.commitment();
    run(f);
}

#[test(should_fail_with = "out partial")]
fn rejects_output_to_another_key() {
    let mut f = fixture(0x1234, false);
    let other = keys::note_public_key(0x9999);
    let nk = keys::nullifier_key(f.sk);
    f.out_partial = partial_commitment(other, swap_rho(nk, f.nullifiers[0], 1), 0);
    run(f);
}

#[test(should_fail_with = "out partial")]
fn rejects_agent_output_dropping_policy() {
    let mut f = fixture(0x1234, true);
    let npk = keys::note_public_key(f.sk);
    let nk = keys::nullifier_key(f.sk);
    f.out_partial = partial_commitment(npk, swap_rho(nk, f.nullifiers[0], 1), 0);
    run(f);
}

#[test(should_fail_with = "same asset")]
fn rejects_same_asset() {
    let mut f = fixture(0x1234, false);
    f.asset_out = TSLA;
    run(f);
}

#[test(should_fail_with = "epoch ticket")]
fn rejects_wrong_ticket() {
    let mut f = fixture(0x1234, false);
    f.ticket = f.ticket + 1;
    run(f);
}

#[test(should_fail_with = "policy hash")]
fn rejects_agent_with_forged_policy() {
    let mut f = fixture(0x1234, true);
    f.policy.max_in = [1000, 1000, 0, 0]; // looser params than the note commits to
    run(f);
}

#[test(should_fail_with = "policy asset_out")]
fn rejects_agent_asset_outside_policy() {
    let mut f = fixture(0x1234, true);
    f.slots = [0, 2, 0]; // slot 2 is empty; AMD sits in slot 1
    run(f);
}

#[test(should_fail_with = "policy max_in")]
fn rejects_agent_over_max_in() {
    let mut f = with_change(fixture(0x1234, true), 48);
    f.amount_in = 51;
    run(f);
}

#[test(should_fail_with = "policy max_fee")]
fn rejects_agent_over_max_fee() {
    let mut f = with_change(fixture(0x1234, true), 57);
    f.fee = 3;
    run(f);
}

#[test(should_fail_with = "change hint")]
fn rejects_wrong_change_hint() {
    let mut f = fixture(0x1234, true);
    f.change_hint = f.change_hint + 1;
    run(f);
}

#[test(should_fail_with = "change hint")]
fn rejects_unmasked_change_hint() {
    let mut f = fixture(0x1234, true);
    f.change_hint = 59; // the hint must be padded with the nk-derived mask
    run(f);
}

/// The attack the hint stops: the agent adds a note the owner never saw (value 0x5eed5eed5eed,
/// its own rho) next to the owner-funded one. The owner, knowing only nk_A and the public
/// inputs, still recovers the change value and so can open, revoke or claim the change note.
#[test]
fn owner_recovers_change_with_unknown_agent_input() {
    let owner_sk = 0x1234;
    let mut f = fixture(owner_sk, true);
    let npk = keys::note_public_key(f.sk);
    let nk = keys::nullifier_key(f.sk);
    let hidden: u128 = 0x5eed5eed5eed;
    let x = Note { npk, asset: TSLA, value: hidden, rho: 0xc0ffee, policy_hash: f.note_policy };
    let y = Note { npk, asset: TSLA, value: 100, rho: 0xaa, policy_hash: f.note_policy };
    let mut path1: [Field; DEPTH] = merkle::zero_hashes();
    path1[0] = y.commitment(); // tree: [y, x]
    let mut path0: [Field; DEPTH] = merkle::zero_hashes();
    path0[0] = x.commitment();
    f.root = merkle::compute_root(y.commitment(), 0, path0);
    f.in_values = [100, hidden];
    f.in_rhos = [0xaa, 0xc0ffee];
    f.in_positions = [0, 1];
    f.in_paths = [path0, path1];
    f.nullifiers = [nullifier(nk, y.commitment(), 0), nullifier(nk, x.commitment(), 1)];
    f.ticket = epoch_ticket(nk, f.epoch, f.ticket_k);
    f.out_partial = partial_commitment(npk, swap_rho(nk, f.nullifiers[0], 1), f.note_policy);
    let change = hidden + 100 - 40 - 1;
    f = with_change(f, change);
    run(f);

    // The owner's side: public inputs + nk only.
    let recovered = f.change_hint - swap_hint_mask(nk, f.nullifiers[0]);
    assert(recovered == change as Field);
    let opened = Note { npk, asset: TSLA, value: recovered as u128, rho: swap_rho(nk, f.nullifiers[0], 0), policy_hash: f.note_policy };
    assert(opened.commitment() == f.change_commitment);
}

#[test(should_fail_with = "policy route")]
fn rejects_agent_route_outside_policy() {
    let mut f = fixture(0x1234, true);
    f.route = 0x7654321;
    run(f);
}

#[test(should_fail_with = "policy expired")]
fn rejects_expired_agent() {
    let mut f = fixture(0x1234, true);
    let nk = keys::nullifier_key(f.sk);
    f.epoch = EPOCH + 31;
    f.ticket = epoch_ticket(nk, f.epoch, f.ticket_k);
    run(f);
}

#[test(should_fail_with = "policy tickets")]
fn rejects_agent_ticket_over_quota() {
    let mut f = fixture(0x1234, true);
    let nk = keys::nullifier_key(f.sk);
    f.ticket_k = 5;
    f.ticket = epoch_ticket(nk, f.epoch, 5);
    run(f);
}

#[test(should_fail_with = "ticket index")]
fn rejects_agent_ticket_index_wraparound() {
    let mut f = fixture(0x1234, true);
    let nk = keys::nullifier_key(f.sk);
    f.ticket_k = 0x100000002; // truncates to 2 as u32
    f.ticket = epoch_ticket(nk, f.epoch, f.ticket_k);
    run(f);
}

#[test(should_fail_with = "membership")]
fn rejects_agent_note_claimed_as_owner_note() {
    let mut f = fixture(0x1234, true);
    f.note_policy = 0; // skip the policy by pretending the note has none: its commitment differs
    run(f);
}
