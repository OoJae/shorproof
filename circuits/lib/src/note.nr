//! Notes: cm = P2(T_CM, npk, asset, value, rho, policy_hash)
//!        nf = P2(T_NF, nk, cm, position)

use crate::domains::{T_CM, T_NF};
use poseidon::poseidon2::Poseidon2;

pub struct Note {
    pub npk: Field,
    pub asset: Field, // token address as a field element
    pub value: u128, // range-checked by the type: no field wrap-around
    pub rho: Field, // per-note randomness (hiding + uniqueness)
    pub policy_hash: Field, // 0 = owner note; non-zero = agent sub-account policy
}

impl Note {
    pub fn commitment(self) -> Field {
        Poseidon2::hash(
            [T_CM, self.npk, self.asset, self.value as Field, self.rho, self.policy_hash],
            6,
        )
    }
}

pub fn nullifier(nk: Field, cm: Field, position: u32) -> Field {
    Poseidon2::hash([T_NF, nk, cm, position as Field], 4)
}
