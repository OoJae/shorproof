/** Robinhood Chain testnet (46630) deployments and the public end-to-end runs. Source: docs/TESTNET.md. */
export const EXPLORER = "https://explorer.testnet.chain.robinhood.com";

export const CONTRACTS: { name: string; address: string }[] = [
  { name: "Pool v1 (emergency layer)", address: "0x1c100B54143dAEEEc01D9EEe193f52883B09a2ad" },
  { name: "Verifier registry (14-day timelock)", address: "0xDf291d6Fd0e70e4783d5f7b2bc951d179021781B" },
  { name: "Joinsplit verifier (ZK UltraHonk)", address: "0xfc4DdA534f9a2aDF5eCe8919C00c377E6deFc11d" },
  { name: "Shor Bounty canaries", address: "0x558f04399b70c9CAed1300856b0bFD1180D14863" },
  { name: "Hatch", address: "0x143d933773BBCE57b1b91B12e66C07e7E1357009" },
  { name: "Pool v0 (superseded)", address: "0x88142Abade2578a45Ff5dBC20FdD46F530a0af8c" },
  { name: "Relayer", address: "0x047747aC2b18D5Cf15Bf19aeFcE5FBAa9918030a" },
];

export type TestnetTx = { run: "direct" | "relayed"; label: string; step: string; hash: string; gas?: string; sender: string; note: string };

export const TESTNET_TXS: TestnetTx[] = [
  {
    run: "direct",
    label: "Shield 1 TSLA",
    step: "Shield 1 TSLA (test)",
    hash: "0x7f3e39f78b7602dd5cf853c22b369e40b96fa4f900b088406d823a449b7b006f",
    gas: "992,252",
    sender: "Depositor",
    note: "Only a hash goes public. The note's opening is sealed to its owner with X-Wing (1,264 bytes).",
  },
  {
    run: "direct",
    label: "Private spend",
    step: "Unshield 0.4, keep 0.6 private",
    hash: "0xce79411bc79f94f95820263e8ccd056934c713cd46e1f374978a2623a42fd772",
    gas: "4,620,604",
    sender: "Depositor",
    note: "Zero-knowledge proof generated on a laptop in 835 ms.",
  },
  {
    run: "direct",
    label: "Spend change note",
    step: "Spend the private change note",
    hash: "0x268a6df8d544ebaf335335b4a01c3a6b4e2b37548505d57323e60f80e408fd0b",
    gas: "4,683,297",
    sender: "Depositor",
    note: "A note that only ever existed inside the pool, found by post-quantum trial decryption.",
  },
  {
    run: "relayed",
    label: "Shield 1 TSLA",
    step: "Shield 1 TSLA (test)",
    hash: "0x323c0e66c364722115df15b3b837c87bc5a0fcc7483395c4f524f65207c599af",
    sender: "Depositor",
    note: "Public, like any deposit.",
  },
  {
    run: "relayed",
    label: "Relayed unshield",
    step: "Unshield 0.4 to a brand-new address",
    hash: "0x666f3a55a43989c13613284807aa458df9b2cae563359967766a1ace90b8088f",
    sender: "Relayer",
    note: "Sent by the relayer, so the depositor's wallet never touches it. The 0.001 TSLA fee is bound into the proof.",
  },
  {
    run: "relayed",
    label: "Relayed spend",
    step: "Spend the private change note",
    hash: "0x800a23dd25efd676d16ed82c566c62e1a78f6e4a4e1f6008c6d912ebf76b8a07",
    sender: "Relayer",
    note: "Fee 0.001 TSLA, paid from inside the pool.",
  },
];
