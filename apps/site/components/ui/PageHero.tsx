import { Art } from "@/components/brand/Art";
import type { ArtName } from "@/lib/art";

/** Inner-page header: kicker, a line-masked serif title that rises on load, a lead, and a quiet rosette. */
export function PageHero({
  kicker,
  lines,
  children,
  art,
}: {
  kicker: React.ReactNode;
  lines: React.ReactNode[];
  children?: React.ReactNode;
  art: ArtName;
}) {
  return (
    <header className="intro relative overflow-hidden border-b border-rule">
      {/* Fade wrapper animates opacity to 1; the dimming lives on the image so the two don't fight. */}
      <div
        aria-hidden
        className="intro-fade pointer-events-none absolute -right-[22vw] top-0 h-[70vw] w-[70vw] md:-right-[8vw] md:-top-[4vw] md:h-[46vw] md:w-[46vw]"
      >
        <Art name={art} className="h-full w-full opacity-30 [mask-image:linear-gradient(to_bottom,transparent_0%,black_40%)]" />
      </div>
      <div className="wrap relative pb-16 pt-32 sm:pb-20 sm:pt-40">
        <p className="kicker intro-fade" style={{ "--d": "0.05s" } as React.CSSProperties}>
          {kicker}
        </p>
        <h1 className="h2 mt-6 max-w-[16ch]">
          {lines.map((l, i) => (
            <span key={i} className="line">
              <span style={{ "--d": `${0.12 + i * 0.08}s` } as React.CSSProperties}>{l}</span>
            </span>
          ))}
        </h1>
        {children && (
          <div className="intro-fade lead mt-8 max-w-[52ch] text-bone/85" style={{ "--d": "0.45s" } as React.CSSProperties}>
            {children}
          </div>
        )}
      </div>
    </header>
  );
}
