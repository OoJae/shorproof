"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const ENS = /^[^\s/]+\.eth$/i;

export function ScoreForm({ size = "lg" }: { size?: "lg" | "sm" }) {
  const router = useRouter();
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const v = value.trim();
    if (!ADDR.test(v) && !ENS.test(v)) {
      setError("Enter a 0x address or an ENS name (like vitalik.eth).");
      return;
    }
    setError(null);
    startTransition(() => router.push(`/score/${encodeURIComponent(v)}`));
  }

  const big = size === "lg";
  return (
    <form onSubmit={submit} className="w-full">
      <div className={`flex w-full flex-col gap-3 sm:flex-row ${big ? "" : "max-w-xl"}`}>
        <input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="0x… or name.eth"
          spellCheck={false}
          autoComplete="off"
          aria-label="Wallet address or ENS name"
          className={`flex-1 rounded-xl border border-line bg-panel px-4 font-mono text-ink placeholder:text-mute/60 focus:border-lattice focus:outline-none ${big ? "py-4 text-base" : "py-3 text-sm"}`}
        />
        <button
          type="submit"
          disabled={pending}
          className={`rounded-xl bg-lattice font-semibold text-void transition hover:brightness-110 disabled:opacity-60 ${big ? "px-7 py-4" : "px-5 py-3 text-sm"}`}
        >
          {pending ? "Scanning…" : "Is it Shorproof?"}
        </button>
      </div>
      {error && <p className="mt-2 text-sm text-danger">{error}</p>}
      <p className="mt-2 text-xs text-mute">We don&apos;t log or store the addresses you check.</p>
    </form>
  );
}
