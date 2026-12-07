//! Domain-separation tags. Every hash starts with one, so no two contexts can collide.
//! Values are fixed forever once deployed: changing one changes every commitment.

pub global T_AUTH: Field = 0x53500001; // "SP" 0001: spend-authorization key
pub global T_NK: Field = 0x53500002; //   nullifier key
pub global T_NPK: Field = 0x53500003; //  note public key (owner tag)
pub global T_CM: Field = 0x53500004; //   note commitment
pub global T_NF: Field = 0x53500005; //   nullifier
pub global T_NODE: Field = 0x53500006; // Merkle internal node
pub global T_PNOTE: Field = 0x53500007; // partial note (the private half of a commitment)
