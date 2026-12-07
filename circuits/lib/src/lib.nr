//! Shorproof circuit library — notes, keys, Merkle membership.
//!
//! Everything here is hash-based (Poseidon2 over BN254's scalar field): commitments,
//! nullifiers, spend authorization and the note tree. No elliptic-curve operation is
//! used for ownership or note encryption — that's what keeps past activity private
//! against a future quantum adversary. (Proof *soundness* still relies on BN254 in v1;
//! see docs/CLAIMS.md.)

pub mod domains;
pub mod keys;
pub mod note;
pub mod merkle;
pub mod order;
pub mod policy;
mod vectors;
