/** Robinhood Chain testnet (46630) deployments and the public end-to-end runs. Source: docs/TESTNET.md. */
export const EXPLORER = "https://explorer.testnet.chain.robinhood.com";

export const CONTRACTS: { name: string; address: string }[] = [
  { name: "Pool v1 (emergency layer)", address: "0x1c100B54143dAEEEc01D9EEe193f52883B09a2ad" },
  { name: "Verifier registry (14-day timelock)", address: "0xDf291d6Fd0e70e4783d5f7b2bc951d179021781B" },
  { name: "Joinsplit verifier (ZK UltraHonk)", address: "0xfc4DdA534f9a2aDF5eCe8919C00c377E6deFc11d" },
  { name: "Shor Bounty canaries", address: "0x558f04399b70c9CAed1300856b0bFD1180D14863" },
  { name: "Hatch", address: "0x143d933773BBCE57b1b91B12e66C07e7E1357009" },
  { name: "Pool v0 (superseded)", address: "0x88142Abade2578a45Ff5dBC20FdD46F530a0af8c" },
  { name: "Public relayer (relay.shorproof.dev)", address: "0xC2A951A22Fdf75b954D24FA69c3a8A658bA0fc62" },
  { name: "Relayer for earlier local runs", address: "0x047747aC2b18D5Cf15Bf19aeFcE5FBAa9918030a" },
];

export type TestnetTx = { run: "relayer" | "wallet"; label: string; step: string; hash: string; gas?: string; sender: string; note: string };

/** Runs on Pool v1. The Pool v0 runs are kept in docs/TESTNET.md. */
export const TESTNET_TXS: TestnetTx[] = [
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
