"use client";

import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";
import { Mark } from "@/components/brand/Mark";

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const ENS = /^[^\s/]+\.eth$/i;

export function ScoreForm({ size = "lg" }: { size?: "lg" | "sm" }) {
  const router = useRouter();
  const id = useId();
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function submit(e: React.FormEvent) {
    e.preventDefault();
    const v = value.trim();
    if (!ADDR.test(v) && !ENS.test(v)) {
      setError("Enter a 0x address or an ENS name, like vitalik.eth.");
      return;
    }
    setError(null);
    startTransition(() => router.push(`/score/${encodeURIComponent(v)}`));
  }

  const big = size === "lg";
  return (
    <form onSubmit={submit} className="w-full" noValidate>
      <label htmlFor={`${id}-addr`} className="kicker block">
        Wallet address or ENS name
      </label>
      <div className={`mt-3 flex w-full flex-col gap-3 sm:flex-row sm:items-stretch ${big ? "" : "max-w-2xl"}`}>
        <input
          id={`${id}-addr`}
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            if (error) setError(null);
          }}
          placeholder="0x… or name.eth"
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="off"
          inputMode="text"
          aria-invalid={error ? true : undefined}
          aria-describedby={`${id}-note${error ? ` ${id}-err` : ""}`}
          className={`mono min-w-0 flex-1 rounded-full border border-ash/70 bg-transparent px-6 text-bone transition-colors duration-300 placeholder:text-ash/80 hover:border-bone/80 focus:border-copper focus:outline-none ${
            big ? "h-14 text-base" : "h-12 text-sm"
          }`}
        />
        <button type="submit" disabled={pending} className={`btn btn-primary ${big ? "!min-h-14 !px-7" : "!min-h-12"}`}>
          {pending ? (
            <>
              <Mark className="spin h-5 w-5" color="currentColor" variant="small" />
              Checking
            </>
          ) : (
            <>
              Is it Shorproof? <span className="arrow" aria-hidden>→</span>
            </>
          )}
        </button>
      </div>
      <p id={`${id}-err`} role="alert" className="mt-3 min-h-[1.25rem] text-sm text-copper">
        {error}
      </p>
      <p id={`${id}-note`} className="text-xs leading-relaxed text-ash">
        We don&apos;t log the addresses you check or save them to disk. A result stays in memory for five minutes
        so its share image doesn&apos;t re-scan. The site is served through Cloudflare, which, like any web host,
        may keep standard request logs.
      </p>
    </form>
  );
}
