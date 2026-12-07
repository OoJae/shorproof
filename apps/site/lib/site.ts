import { SHOR_CA } from "@/lib/treasury";

export const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL ?? "http://localhost:3000";
export const X_HANDLE = process.env.NEXT_PUBLIC_X_HANDLE || "ShorProof_dev";
/** The live $SHOR contract (launched on Pons 2026-12-07). NEXT_PUBLIC_SHOR_ADDRESS overrides it. */
export const SHOR_ADDRESS = process.env.NEXT_PUBLIC_SHOR_ADDRESS || SHOR_CA;

export const DISCLAIMER =
  "Shorproof is independent and not affiliated with, endorsed by, or sponsored by Robinhood Markets, Inc. or its affiliates. " +
  "The protocol is in development and unaudited. Nothing here is investment, legal, or tax advice. " +
  "Q-Score is an informational estimate from public on-chain data.";
