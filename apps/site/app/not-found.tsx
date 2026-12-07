import Link from "next/link";
import { Art } from "@/components/brand/Art";

export default function NotFound() {
  return (
    <div className="wrap intro grid min-h-[90svh] grid-cols-12 items-center gap-x-5 pb-16 pt-32">
      <div className="col-span-12 lg:col-span-7">
        <p className="kicker intro-fade">404 · Not found</p>
        <h1 className="h2 mt-5">
          <span className="line">
            <span>This page was</span>
          </span>
          <span className="line">
            <span style={{ "--d": "0.08s" } as React.CSSProperties}>
              <em>never on-chain.</em>
            </span>
          </span>
        </h1>
        <p className="intro-fade lead mt-6 max-w-[40ch] text-bone/85" style={{ "--d": "0.3s" } as React.CSSProperties}>
          The link may be old, or it may have a typo. Everything that exists is one click away.
        </p>
        <div className="intro-fade mt-10 flex flex-wrap gap-3" style={{ "--d": "0.4s" } as React.CSSProperties}>
          <Link href="/" className="btn btn-primary">
            Back to Shorproof <span className="arrow" aria-hidden>→</span>
          </Link>
          <Link href="/#qscore" className="btn btn-ghost">
            Check a wallet
          </Link>
        </div>
      </div>
      {/* The broken seal, at rest. */}
      <div className="intro-fade col-span-12 hidden lg:col-span-4 lg:col-start-9 lg:block">
        <Art name="lost-page" className="h-auto w-full opacity-60" />
      </div>
    </div>
  );
}
