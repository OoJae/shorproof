import { latticeRing, strandPaths } from "@/lib/guilloche";

export const COPPER = "#D9773F";

/** Strand geometry for the mark, computed once at module load (server and client identical). */
export function markStrands(variant: "full" | "small" = "full") {
  const small = variant === "small";
  return strandPaths(
    (k, n, t) => latticeRing(k, n, t, { R: 0.62, r: small ? 0.27 : 0.3, winds: small ? 5 : 7, scallop: 0 }),
    small ? 4 : 6,
    small ? 120 : 180,
    100,
  );
}

const FULL = markStrands("full");
const SMALL = markStrands("small");

/**
 * The lattice seal mark: a ring of strands woven both ways around a torus, seen face-on.
 * `small` is the favicon-weight version (fewer, thicker strands).
 */
export function Mark({
  className,
  color = COPPER,
  variant = "full",
  title,
}: {
  className?: string;
  color?: string;
  variant?: "full" | "small";
  title?: string;
}) {
  const paths = variant === "small" ? SMALL : FULL;
  return (
    <svg
      viewBox="0 0 100 100"
      className={className}
      role={title ? "img" : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
    >
      <g fill="none" stroke={color} strokeWidth={variant === "small" ? 5 : 2.6} strokeLinejoin="round">
        {paths.map((d, i) => (
          <path key={i} d={d} />
        ))}
      </g>
    </svg>
  );
}
