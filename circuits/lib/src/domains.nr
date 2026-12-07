//! Domain-separation tags. Every hash starts with one, so no two contexts can collide.
//! Values are fixed forever once deployed: changing one changes every commitment.

pub global T_AUTH: Field = 0x53500001; // "SP" 0001: spend-authorization key
pub global T_NK: Field = 0x53500002; //   nullifier key
pub global T_NPK: Field = 0x53500003; //  note public key (owner tag)
pub global T_CM: Field = 0x53500004; //   note commitment
pub global T_NF: Field = 0x53500005; //   nullifier
pub global T_NODE: Field = 0x53500006; // Merkle internal node
pub global T_PNOTE: Field = 0x53500007; // partial note (the private half of a commitment)
pub global T_POLICY: Field = 0x53500008; // agent policy (owner + params)
pub global T_PARAMS: Field = 0x53500009; // agent policy parameters
pub global T_TICKET: Field = 0x5350000a; // epoch ticket (per-epoch swap quota)
pub global T_SWAP_RHO: Field = 0x5350000b; // randomness of swap outputs
pub global T_SWAP_HINT: Field = 0x5350000c; // pad for a swap's published change value
pub global T_ORDER: Field = 0x5350000d; // batch order commitment (docs/BATCH.md)
pub global T_ORDER_HINT: Field = 0x5350000e; // pad for an order's published amounts
