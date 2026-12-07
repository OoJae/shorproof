import { ScoreForm } from "@/components/ScoreForm";
import { Art } from "@/components/brand/Art";

export default function NotFound() {
  return (
    <div className="wrap intro grid min-h-[80svh] grid-cols-12 items-center gap-x-5 pb-16 pt-32">
      <div className="col-span-12 lg:col-span-7">
        <p className="kicker intro-fade">Q-Score</p>
        <h1 className="h2 mt-5">
          <span className="line">
            <span>We couldn&apos;t resolve</span>
          </span>
          <span className="line">
            <span style={{ "--d": "0.08s" } as React.CSSProperties}>
              <em>that address.</em>
            </span>
          </span>
        </h1>
        <p className="intro-fade lead mt-6 max-w-[46ch] text-bone/85" style={{ "--d": "0.3s" } as React.CSSProperties}>
          Use a 0x address, or an ENS name that resolves on Ethereum mainnet.
        </p>
        <div className="intro-fade mt-10 max-w-2xl" style={{ "--d": "0.4s" } as React.CSSProperties}>
          <ScoreForm size="sm" />
        </div>
      </div>
      <div className="intro-fade col-span-12 hidden lg:col-span-4 lg:col-start-9 lg:block">
        <Art name="lost-score" className="h-auto w-full opacity-50" />
      </div>
    </div>
  );
}
