//! Append-only Poseidon2 Merkle tree. Roots are computed ON-CHAIN (never accepted from a
//! proof), which the Q-Day exit hatch depends on.

use crate::domains::T_NODE;
use poseidon::poseidon2::Poseidon2;

pub fn hash_node(left: Field, right: Field) -> Field {
    Poseidon2::hash([T_NODE, left, right], 3)
}

/// Root implied by `leaf` at `index` with sibling `path` (leaf level first).
pub fn compute_root<let DEPTH: u32>(leaf: Field, index: u32, path: [Field; DEPTH]) -> Field {
    let bits: [bool; DEPTH] = (index as Field).to_le_bits();
    let mut node = leaf;
    for i in 0..DEPTH {
        node = if bits[i] {
            hash_node(path[i], node)
        } else {
            hash_node(node, path[i])
        };
    }
    node
}

/// Roots of all-empty subtrees: Z[0] = 0 (empty leaf), Z[i+1] = H(Z[i], Z[i]).
pub fn zero_hashes<let DEPTH: u32>() -> [Field; DEPTH] {
    let mut z = [0; DEPTH];
    for i in 1..DEPTH {
        z[i] = hash_node(z[i - 1], z[i - 1]);
    }
    z
}
