/** Robinhood Chain testnet (46630) deployments and the public end-to-end runs. Source: docs/TESTNET.md. */
export const EXPLORER = "https://explorer.testnet.chain.robinhood.com";

export const CONTRACTS: { name: string; address: string }[] = [
  { name: "Pool v3 (sealed batch auctions, current)", address: "0x438b4467F8f833673e868401a3792b98A429739E" },
  { name: "Order verifier (ZK UltraHonk)", address: "0x6Ac42521013d07e72087940122393A46dAb59a9e" },
  { name: "Batch verifier (ZK UltraHonk)", address: "0x41Abd0b9Aa6d829e9c5072f8802C12364fBCb990" },
  { name: "Batch hatch (exit for open orders)", address: "0x6CF0f744Df0dfB3515DEFe16a48e0A74cb47EDBf" },
  { name: "Pool v2 (private swaps)", address: "0xa6b1874d36aA7C0EED8D70191f3686839336aCEA" },
  { name: "Swap verifier (ZK UltraHonk)", address: "0xBcD4C05A2c932Bb6db5Afc3D23F15Df2365Dc762" },
  { name: "Uniswap v4 swap adapter", address: "0x006c722c92afEEA4551f5dcBE41B1c5679eb898D" },
  { name: "Pool v1 (emergency layer)", address: "0x1c100B54143dAEEEc01D9EEe193f52883B09a2ad" },
  { name: "Verifier registry (14-day timelock)", address: "0xDf291d6Fd0e70e4783d5f7b2bc951d179021781B" },
  { name: "Joinsplit verifier (ZK UltraHonk)", address: "0xfc4DdA534f9a2aDF5eCe8919C00c377E6deFc11d" },
  { name: "Shor Bounty canaries", address: "0x558f04399b70c9CAed1300856b0bFD1180D14863" },
  { name: "Hatch", address: "0x143d933773BBCE57b1b91B12e66C07e7E1357009" },
  { name: "Pool v0 (superseded)", address: "0x88142Abade2578a45Ff5dBC20FdD46F530a0af8c" },
  { name: "Public relayer (relay.shorproof.dev)", address: "0xC2A951A22Fdf75b954D24FA69c3a8A658bA0fc62" },
  { name: "Relayer for earlier local runs", address: "0x047747aC2b18D5Cf15Bf19aeFcE5FBAa9918030a" },
];

export type TestnetTx = {
  run: "batch" | "batch-wallet" | "swap" | "relayer" | "wallet";
  label: string;
  step: string;
  hash: string;
  gas?: string;
  sender: string;
  note: string;
};

/**
 * "batch" and "batch-wallet" ran on Pool v3 (2026-12-13); "swap" on Pool v2 (2026-12-09);
 * "relayer" and "wallet" on Pool v1. Pool v0 runs are in docs/TESTNET.md.
 */
export const TESTNET_TXS: TestnetTx[] = [
  {
    run: "batch",
    label: "Shield 0.3 AMD",
    step: "Shield 0.3 AMD (test) into Pool v3",
    hash: "0x2e65bbf2ef22c930f61f3d3613eda2f9e530a4541c157cb583986cc5aafad183",
    gas: "984,611",
    sender: "Depositor",
    note: "A public deposit, like any shield. 0.3 AMZN went in the same way.",
  },
  {
    run: "batch",
    label: "Order 1",
    step: "Sealed order: 0.15 AMD for AMZN",
    hash: "0xa32a712c852f9a88222f113bac76897dfe6a31e978b1431d7b03ed9e19fb7e28",
    gas: "4,574,158",
    sender: "Relayer",
    note: "The chain sees the pair, the 10-minute window and a commitment. Side, size and limit (at least 0.129574 AMZN) are sealed to the solver with X-Wing. Proved in 275 ms on a laptop.",
  },
  {
    run: "batch",
    label: "Order 2",
    step: "Sealed order: 0.1 AMZN for AMD, the opposite side",
    hash: "0x6cc4ac49917962ae06d327e6ad1b05ece08d7d11ae4a8d86eaa06bac854af8b4",
    gas: "4,619,692",
    sender: "Relayer",
    note: "Same pair, same window. From the outside it looks like the first order.",
  },
  {
    run: "batch",
    label: "Order 3",
    step: "Sealed order: 0.1 AMD for AMZN",
    hash: "0x611aeae62a439ef39a2f7fc6c7a7ad1246373c6a8b0a71db1f7acc32c404c436",
    gas: "4,557,180",
    sender: "Relayer",
    note: "Placed to be cancelled in the next step.",
  },
  {
    run: "batch",
    label: "Cancel",
    step: "Cancel order 3",
    hash: "0x87c2a922278151f2cd551f44f5542152ff68ef7dcb736e9cea7b18f3b9186c59",
    gas: "4,554,032",
    sender: "Relayer",
    note: "The 0.1 AMD and its 0.001 solver fee came back as a new private note. A second cancel was refused.",
  },
  {
    run: "batch",
    label: "Settlement",
    step: "The public solver settles the batch at 0.912660 AMZN per AMD",
    hash: "0xe8a196345b5e5db9e88868263f4bd93cb218aa85ed07ab87bfdab95d1f8b7218",
    gas: "4,871,711",
    sender: "Relayer",
    note: "One proof for the whole batch. 0.15 AMD became 0.136899 AMZN and 0.1 AMZN became 0.109570 AMD: one price, both above their limits, and the balances add up to the wei.",
  },
  {
    run: "batch-wallet",
    label: "Wallet order",
    step: "Sealed order from the browser wallet: 0.01 AMD for AMZN",
    hash: "0x523e1483677e86f89324258fbff9f3a70a4451d6f5606d57a120d5d1da32e588",
    gas: "4,574,138",
    sender: "Relayer",
    note: "Placed from the Swap tab's Batch order. The order proof took 0.37 s in the browser.",
  },
  {
    run: "batch-wallet",
    label: "Wallet cancel",
    step: "Cancelled from Your orders",
    hash: "0x4f4c5efc8a42c1af3054ff4115868b4356e7637f8a863d3e976a6f811e025bd7",
    gas: "4,549,758",
    sender: "Relayer",
    note: "The cancel proof took 0.27 s in the browser; 0.011 AMD came back.",
  },
  {
    run: "swap",
    label: "Shield 0.2 AMD",
    step: "Shield 0.2 AMD (test) into Pool v2",
    hash: "0x6e33c0150f648095ef199bad52db606d1f513fe0c2afc93054d462c0c3e12a78",
    gas: "974,149",
    sender: "Depositor",
    note: "The only transaction the deposit wallet sends. Everything after it goes through the relayer.",
  },
  {
    run: "swap",
    label: "Private swap",
    step: "Swap 0.05 AMD for 0.0486 AMZN privately",
    hash: "0x523b916171b90b5749b168d392b0d943fe040f7a1454959b3d842575a345a57c",
    gas: "4,871,229",
    sender: "Relayer",
    note: "Through a Uniswap v4 pool, with the minimum set from a fresh quote at 1% slippage. Proof made on a laptop in 1.27 s; verifying it on-chain is 3.5M of the 4.87M gas.",
  },
  {
    run: "swap",
    label: "Fund an agent",
    step: "Give an AI agent 0.05 AMD under a policy",
    hash: "0x5a182563351c65157083656f9608107b4933aacfb51d9be2827edbfc0a9bc77f",
    gas: "4,644,176",
    sender: "Relayer",
    note: "The policy lives inside the note: only AMD/AMZN on this route, at most 0.02 per swap, 3 swaps a day, for 7 days. Nothing about it is public.",
  },
  {
    run: "swap",
    label: "Agent swap",
    step: "The agent swaps 0.02 AMD for 0.0188 AMZN",
    hash: "0x07ee8dfbdad95e3f4961ab73da9ac6b8d8296402ecffbc38e63bb5bb3ce8a051",
    gas: "4,860,833",
    sender: "Relayer",
    note: "Proved with the agent's own key and the policy, in 1.24 s. The agent can trade inside the policy, but can't withdraw or send the funds anywhere.",
  },
  {
    run: "swap",
    label: "Revoke",
    step: "The owner takes back the agent's remaining 0.029 AMD",
    hash: "0x11504af5a76fe6e4376587d6cc7fa78fa6b877537b30206113ad54cb6c748c67",
    gas: "4,644,090",
    sender: "Relayer",
    note: "Moves the agent's change back into a plain owner note, which ends the agent's access.",
  },
  {
    run: "relayer",
    label: "Shield 1 AMD",
    step: "Shield 1 AMD (test)",
    hash: "0x0bc84508301ca526ece1c32a71548dbd99ed583f07e39852cd3336aeddced8b6",
    gas: "952,288",
    sender: "Depositor",
    note: "Public, like any deposit. Only a hash of the note goes on-chain; its opening is sealed to the owner with X-Wing (1,264 bytes).",
  },
  {
    run: "relayer",
    label: "Relayed unshield",
    step: "Unshield 0.4 to a brand-new address",
    hash: "0x385a65964c2d6090dfc1599cb25bd434ab5540f75a4a4b9b8da77f9aee9c0a0b",
    gas: "4,697,458",
    sender: "Relayer",
    note: "Submitted by relay.shorproof.dev, so the depositor's wallet never touches it. Proof generated on a laptop in 795 ms; the 0.001 AMD fee is bound into it.",
  },
  {
    run: "relayer",
    label: "Relayed spend",
    step: "Spend the private change note",
    hash: "0xbdcc3f5644bd0e9ac6ccfeca31437aa25a0c847f9e1ea3d95d282218bb9effa7",
    gas: "4,682,120",
    sender: "Relayer",
    note: "A note that only ever existed inside the pool, found by post-quantum trial decryption.",
  },
  {
    run: "wallet",
    label: "Wallet shield",
    step: "Shield 0.5 TSLA (test) to a wallet account",
    hash: "0xe6b1c9446d00ffa57d1a56c3bcdef63a94c907363601a8d9b70fb2b061aae265",
    gas: "971,337",
    sender: "Depositor",
    note: "Sent to the account's shielded address, derived from its 24-word recovery phrase.",
  },
  {
    run: "wallet",
    label: "Wallet withdraw",
    step: "Withdraw 0.2 TSLA from the wallet",
    hash: "0xa1c3b3ec19c847c388e32e5c40b18dc262177c9a3b2ef8badefe92083eae40e9",
    gas: "4,743,081",
    sender: "Relayer",
    note: "Proved in the browser in 0.35 s. Afterwards the pool's accounted balance matched its token balance exactly.",
  },
];
