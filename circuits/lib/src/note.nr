//! Notes are committed in two halves so the private half never has to be revealed:
//!
//!   partial = P2(T_PNOTE, npk, rho, policy_hash)   private half: owner, randomness, policy
//!   cm      = P2(T_CM, partial, asset, value)      public half added by whoever knows it
//!   nf      = P2(T_NF, nk, cm, position)
//!
//! A shield publishes only `partial` (plus the public asset and amount), and the Pool computes
//! `cm` on-chain. Swaps do the same with the output asset and amount. Revealing npk on shield
//! would link every deposit made by the same owner, and partial notes avoid that.

use crate::domains::{T_CM, T_NF, T_PNOTE};
use poseidon::poseidon2::Poseidon2;

pub struct Note {
    pub npk: Field,
    pub asset: Field, // token address as a field element
    pub value: u128, // range-checked by the type: no field wrap-around
    pub rho: Field, // per-note randomness (hiding + uniqueness)
    pub policy_hash: Field, // 0 = owner note; non-zero = agent sub-account policy
}

pub fn partial_commitment(npk: Field, rho: Field, policy_hash: Field) -> Field {
    Poseidon2::hash([T_PNOTE, npk, rho, policy_hash], 4)
}

pub fn complete_commitment(partial: Field, asset: Field, value: u128) -> Field {
    Poseidon2::hash([T_CM, partial, asset, value as Field], 4)
}

impl Note {
    pub fn partial(self) -> Field {
        partial_commitment(self.npk, self.rho, self.policy_hash)
    }

    pub fn commitment(self) -> Field {
        complete_commitment(self.partial(), self.asset, self.value)
    }
}

pub fn nullifier(nk: Field, cm: Field, position: u32) -> Field {
    Poseidon2::hash([T_NF, nk, cm, position as Field], 4)
}

/// Randomness of a swap's outputs (i = 0 change, 1 output), fixed by the spender's nk and the
/// first nullifier. Enforced in the swap circuit, so whoever holds the note key (including an
/// owner who derived an agent's key) can always find and open swap outputs: an agent can't
/// strand them behind randomness only it knows.
pub fn swap_rho(nk: Field, nf0: Field, i: Field) -> Field {
    Poseidon2::hash([crate::domains::T_SWAP_RHO, nk, nf0, i], 4)
}
