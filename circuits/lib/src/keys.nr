//! Hash-based keys. Spending requires knowing `sk` — a preimage — not an ECDSA signature.

use crate::domains::{T_AUTH, T_NK, T_NPK};
use poseidon::poseidon2::Poseidon2;

pub fn auth(sk: Field) -> Field {
    Poseidon2::hash([T_AUTH, sk], 2)
}

/// Secret nullifier key: nullifiers depend on it, so even a proof forger who knows a
/// note's opening cannot compute its nullifier without the owner's sk.
pub fn nullifier_key(sk: Field) -> Field {
    Poseidon2::hash([T_NK, sk], 2)
}

/// Note public key: what senders put in a note's commitment to pay this owner.
pub fn note_public_key(sk: Field) -> Field {
    Poseidon2::hash([T_NPK, auth(sk)], 2)
}
