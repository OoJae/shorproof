//! Spike: zero-knowledge-style proofs of a compiled Noir circuit over WHIR, with keccak as the only hash.
//! See docs/spikes/CONSTRAINTS.md. Not reviewed, and not for real funds.

pub mod argument;
#[cfg(target_arch = "wasm32")]
pub mod browser;
pub mod circuit;
