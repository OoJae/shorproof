/**
 * Public $SHOR treasury facts. Every value here was read on-chain; marketing/TREASURY.md is the long-form ledger.
 * To log a fee claim, an outflow or a founder buy, add a row below and redeploy.
 */
export const EXPLORER = "https://robinhoodchain.blockscout.com";

export const SHOR_CA = "0xC15f6014B0be6a0c309B482705f52A6e8C7b3f1E";

export const LAUNCH = {
  tx: "0x6fc01dc98434441a69a69c9c18591dd02f165665fc6a9cfb5e4edbf02d7bee2f",
  block: 132491938,
  when: "7 December 2026, 19:19 UTC",
  feeWallet: "0x69aDbD0fe4c5323EACbd2586C76163F7725eAF8a",
  locker: "0xa147624fD91Da5586ED01506ddF598888e7a4631",
};

export const UPDATED = "7 December 2026";

export type LedgerRow = { date: string; what: string; amount: string; tx: string };
/** Fee claims and every movement out of the fee wallet, newest first. */
export const LEDGER: LedgerRow[] = [];

export type FounderBuy = { date: string; wallet: string; eth: string; shor: string; tx: string };
/** Open-market buys by the founder, from a published personal wallet, newest first. */
export const FOUNDER_BUYS: FounderBuy[] = [];

export const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
