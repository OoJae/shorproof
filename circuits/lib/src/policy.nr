//! Agent policies and epoch tickets (docs/SWAP.md).
//!
//!   params_hash = P2(T_PARAMS, assets[4], max_in[4], max_fee[4], routes[4], expiry_epoch, tickets)
//!   policy_hash = P2(T_POLICY, owner_npk, params_hash)
//!   ticket      = P2(T_TICKET, nk, epoch, k)
//!
//! A note with policy_hash != 0 belongs to an agent sub-account. The swap circuit enforces the
//! policy on it; the joinsplit circuit lets only the owner (who knows owner_sk) spend it.

use crate::domains::{T_PARAMS, T_POLICY, T_TICKET};
use poseidon::poseidon2::Poseidon2;

pub global SLOTS: u32 = 4;

pub struct Policy {
    pub assets: [Field; SLOTS], // 0 = empty slot
    pub max_in: [u128; SLOTS], // per swap, in the asset's raw units
    pub max_fee: [u128; SLOTS], // per swap relayer fee, same units
    pub routes: [Field; SLOTS], // keccak256(route) mod p; 0 = empty slot
    pub expiry_epoch: u32, // last epoch (day) the agent may swap
    pub tickets_per_epoch: u32, // swaps per epoch
}

impl Policy {
    pub fn empty() -> Self {
        Policy {
            assets: [0; SLOTS],
            max_in: [0; SLOTS],
            max_fee: [0; SLOTS],
            routes: [0; SLOTS],
            expiry_epoch: 0,
            tickets_per_epoch: 0,
        }
    }

    pub fn params_hash(self) -> Field {
        let mut x: [Field; 19] = [0; 19];
        x[0] = T_PARAMS;
        for i in 0..SLOTS {
            x[1 + i] = self.assets[i];
            x[5 + i] = self.max_in[i] as Field;
            x[9 + i] = self.max_fee[i] as Field;
            x[13 + i] = self.routes[i];
        }
        x[17] = self.expiry_epoch as Field;
        x[18] = self.tickets_per_epoch as Field;
        Poseidon2::hash(x, 19)
    }

    /// One swap within the policy. `slots` = [asset_in slot, asset_out slot, route slot],
    /// chosen by the prover; `k` is the ticket index for this epoch.
    pub fn check_swap(
        self,
        asset_in: Field,
        asset_out: Field,
        amount_in: u128,
        fee: u128,
        route: Field,
        epoch: u32,
        k: Field,
        slots: [u32; 3],
    ) {
        assert((slots[0] < SLOTS) & (slots[1] < SLOTS) & (slots[2] < SLOTS), "policy slot");
        assert((asset_in != 0) & (self.assets[slots[0]] == asset_in), "policy asset_in");
        assert((asset_out != 0) & (self.assets[slots[1]] == asset_out), "policy asset_out");
        assert(amount_in <= self.max_in[slots[0]], "policy max_in");
        assert(fee <= self.max_fee[slots[0]], "policy max_fee");
        assert((route != 0) & (self.routes[slots[2]] == route), "policy route");
        assert(epoch <= self.expiry_epoch, "policy expired");
        // k must be a small integer: a truncating cast alone would let k + 2^32 mint new tickets.
        let k32 = k as u32;
        assert(k32 as Field == k, "ticket index");
        assert(k32 < self.tickets_per_epoch, "policy tickets");
    }
}

pub fn policy_hash(owner_npk: Field, params_hash: Field) -> Field {
    Poseidon2::hash([T_POLICY, owner_npk, params_hash], 3)
}

pub fn epoch_ticket(nk: Field, epoch: u32, k: Field) -> Field {
    Poseidon2::hash([T_TICKET, nk, epoch as Field, k], 4)
}
