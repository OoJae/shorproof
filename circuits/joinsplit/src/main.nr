//! Joinsplit: spend 2 notes, create 2 notes, optionally unshield `public_out` to a public
//! address and pay a relayer `fee` — all in one asset. Covers private transfer,
//! split/merge and unshield. (Shield needs no proof: the contract computes the
//! commitment on-chain. Swaps use the separate `swap` circuit.)
//!
//! Public inputs are checked by the Pool contract:
//!   root            — must be in the on-chain root history
//!   nullifiers      — must be unspent; marked spent
//!   out_commitments — appended to the tree
//!   asset, public_out, fee — token movements the contract executes
//!   ext_hash        — keccak(recipient, relayer, deadline, chainId, pool) mod p, binds the
//!                     proof to exactly one execution context (no front-running/replay)
//!
//! Inputs may be agent notes (policy_hash != 0) only if the prover also knows the OWNER's key
//! named in the policy: that's how an owner revokes an agent. The agent itself, which knows only
//! the note key, can never spend through here (docs/SWAP.md).

use shorproof_lib::{keys, merkle, note::{Note, nullifier}, policy::policy_hash};

pub global DEPTH: u32 = 32;

fn main(
    root: pub Field,
    nullifiers: pub [Field; 2],
    out_commitments: pub [Field; 2],
    asset: pub Field,
    public_out: pub u128,
    fee: pub u128,
    ext_hash: pub Field,
    // ---- private ----
    sk: Field,
    in_values: [u128; 2],
    in_rhos: [Field; 2],
    in_positions: [u32; 2],
    in_paths: [[Field; DEPTH]; 2],
    out_npks: [Field; 2],
    out_values: [u128; 2],
    out_rhos: [Field; 2],
    out_policies: [Field; 2],
    in_policy: Field,
    owner_sk: Field,
    params_hash: Field,
) {
    // Bind the execution context (non-zero w.o.p. since it's a hash).
    assert(ext_hash != 0, "ext_hash");
    if in_policy != 0 {
        assert(policy_hash(keys::note_public_key(owner_sk), params_hash) == in_policy, "policy owner");
    }

    let npk = keys::note_public_key(sk);
    let nk = keys::nullifier_key(sk);

    let mut total_in: Field = 0;
    for i in 0..2 {
        let n = Note { npk, asset, value: in_values[i], rho: in_rhos[i], policy_hash: in_policy };
        let cm = n.commitment();
        // Zero-value inputs are padding: membership is skipped, but they still produce a
        // real nullifier, so the same padding note can't be reused to fake anything.
        if in_values[i] != 0 {
            assert(merkle::compute_root(cm, in_positions[i], in_paths[i]) == root, "membership");
        }
        assert(nullifier(nk, cm, in_positions[i]) == nullifiers[i], "nullifier");
        total_in += in_values[i] as Field;
    }
    assert(nullifiers[0] != nullifiers[1], "duplicate input");

    let mut total_out: Field = 0;
    for j in 0..2 {
        let n = Note {
            npk: out_npks[j],
            asset,
            value: out_values[j],
            rho: out_rhos[j],
            policy_hash: out_policies[j],
        };
        assert(n.commitment() == out_commitments[j], "output commitment");
        total_out += out_values[j] as Field;
    }

    // Conservation. All terms < 2^128 and there are ≤ 4 of them, so no field wrap-around.
    assert(total_in == total_out + public_out as Field + fee as Field, "conservation");
}

// ---------------------------------------------------------------------------------------
// Tests: a valid witness plus negative cases. `nargo test --show-output` also prints the
// public inputs of the valid witness, used to build Prover.toml for real proving.
// ---------------------------------------------------------------------------------------

struct Fixture {
    root: Field,
    nullifiers: [Field; 2],
    out_commitments: [Field; 2],
    asset: Field,
    sk: Field,
    in_values: [u128; 2],
    in_rhos: [Field; 2],
    in_positions: [u32; 2],
    in_paths: [[Field; DEPTH]; 2],
    out_npks: [Field; 2],
    out_values: [u128; 2],
    out_rhos: [Field; 2],
}

/// Tree with one real note at index 0 (value 100); input 1 is zero-value padding.
/// Outputs: 60 to a recipient, 30 change; unshield 7, fee 3.
fn fixture() -> Fixture {
    let sk = 0x1234;
    let asset = 0xd0601ce157db5bdc3162bbac2a2c8af5320d9eec; // NVDA stock token (mainnet)
    let npk = keys::note_public_key(sk);
    let nk = keys::nullifier_key(sk);
    let zeros: [Field; DEPTH] = merkle::zero_hashes();

    let n0 = Note { npk, asset, value: 100, rho: 0xaa, policy_hash: 0 };
    let n1 = Note { npk, asset, value: 0, rho: 0xbb, policy_hash: 0 };
    let cm0 = n0.commitment();
    let root = merkle::compute_root(cm0, 0, zeros);

    let recipient_npk = keys::note_public_key(0x9999);
    let o0 = Note { npk: recipient_npk, asset, value: 60, rho: 0xcc, policy_hash: 0 };
    let o1 = Note { npk, asset, value: 30, rho: 0xdd, policy_hash: 0 };

    Fixture {
        root,
        nullifiers: [nullifier(nk, cm0, 0), nullifier(nk, n1.commitment(), 1)],
        out_commitments: [o0.commitment(), o1.commitment()],
        asset,
        sk,
        in_values: [100, 0],
        in_rhos: [0xaa, 0xbb],
        in_positions: [0, 1],
        in_paths: [zeros, zeros],
        out_npks: [recipient_npk, npk],
        out_values: [60, 30],
        out_rhos: [0xcc, 0xdd],
    }
}

fn run(f: Fixture, public_out: u128, fee: u128) {
    run_with_policy(f, public_out, fee, 0, 0, 0);
}

fn run_with_policy(f: Fixture, public_out: u128, fee: u128, in_policy: Field, owner_sk: Field, params_hash: Field) {
    main(
        f.root,
        f.nullifiers,
        f.out_commitments,
        f.asset,
        public_out,
        fee,
        0x42,
        f.sk,
        f.in_values,
        f.in_rhos,
        f.in_positions,
        f.in_paths,
        f.out_npks,
        f.out_values,
        f.out_rhos,
        [0, 0],
        in_policy,
        owner_sk,
        params_hash,
    );
}

#[test]
fn valid_joinsplit_and_print_witness() {
    let f = fixture();
    run(f, 7, 3);
    println(f.root);
    println(f.nullifiers);
    println(f.out_commitments);
    println(f.out_npks);
}

#[test]
fn print_zero_hashes() {
    let zeros: [Field; DEPTH] = merkle::zero_hashes();
    println(zeros);
}

#[test(should_fail_with = "conservation")]
fn rejects_inflation() {
    run(fixture(), 8, 3); // 100 != 60 + 30 + 8 + 3
}

// A wrong sk changes the owner tag (npk), so the note's commitment isn't in the tree:
// rejected at membership before the nullifier check is even reached.
#[test(should_fail_with = "membership")]
fn rejects_wrong_spend_key() {
    let mut f = fixture();
    f.sk = 0x1235;
    run(f, 7, 3);
}

#[test(should_fail_with = "membership")]
fn rejects_unknown_root() {
    let mut f = fixture();
    f.root = f.root + 1;
    run(f, 7, 3);
}

#[test(should_fail_with = "duplicate input")]
fn rejects_same_note_twice() {
    let mut f = fixture();
    f.in_values = [100, 100];
    f.in_rhos = [0xaa, 0xaa];
    f.in_positions = [0, 0];
    f.nullifiers = [f.nullifiers[0], f.nullifiers[0]];
    run(f, 107, 3); // would mint 100 from nothing if allowed
}

#[test(should_fail_with = "output commitment")]
fn rejects_tampered_output() {
    let mut f = fixture();
    f.out_values = [61, 29]; // same total, different split than committed
    run(f, 7, 3);
}

/// The fixture's notes re-made as agent notes (agent key 0x1234) under a policy owned by 0x5555.
fn agent_fixture(owner_sk: Field, params: Field) -> (Fixture, Field) {
    let mut f = fixture();
    let p = policy_hash(keys::note_public_key(owner_sk), params);
    let npk = keys::note_public_key(f.sk);
    let nk = keys::nullifier_key(f.sk);
    let zeros: [Field; DEPTH] = merkle::zero_hashes();
    let n0 = Note { npk, asset: f.asset, value: 100, rho: 0xaa, policy_hash: p };
    let n1 = Note { npk, asset: f.asset, value: 0, rho: 0xbb, policy_hash: p };
    f.root = merkle::compute_root(n0.commitment(), 0, zeros);
    f.nullifiers = [nullifier(nk, n0.commitment(), 0), nullifier(nk, n1.commitment(), 1)];
    (f, p)
}

#[test]
fn owner_moves_agent_notes_out() {
    let (f, p) = agent_fixture(0x5555, 0xabc);
    run_with_policy(f, 7, 3, p, 0x5555, 0xabc);
}

#[test(should_fail_with = "policy owner")]
fn agent_cannot_spend_its_notes_here() {
    // The agent knows its note key (0x1234) but not the owner's: any owner key it tries fails.
    let (f, p) = agent_fixture(0x5555, 0xabc);
    run_with_policy(f, 7, 3, p, 0x1234, 0xabc);
}

#[test(should_fail_with = "membership")]
fn agent_notes_cannot_pass_as_owner_notes() {
    let (f, _) = agent_fixture(0x5555, 0xabc);
    run(f, 7, 3); // in_policy = 0: the commitments differ, so membership fails
}
