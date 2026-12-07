import { markStrands } from "@/components/brand/Mark";

const STRANDS = markStrands("full");

/**
 * A circular seal stamp: text set around a ring with the mark at its centre, like a notary's
 * or a watch caseback's engraving. Used for Q-Score verdicts and on the brand page.
 */
export function Stamp({
  text,
  color = "#D9773F",
  className,
  id,
  fill = "#161412",
}: {
  text: string;
  color?: string;
  className?: string;
  id: string;
  /** Disc behind the stamp so it stays legible over patterns. */
  fill?: string;
}) {
  const ring = `${text} · ${text} · `;
  return (
    <svg viewBox="0 0 200 200" className={className} role="img" aria-label={text}>
      <defs>
        <path id={`${id}-p`} d="M100 100 m-74 0 a74 74 0 1 1 148 0 a74 74 0 1 1 -148 0" />
      </defs>
      <circle cx="100" cy="100" r="97" fill={fill} />
      <circle cx="100" cy="100" r="96" fill="none" stroke={color} strokeWidth="1.5" />
      <circle cx="100" cy="100" r="90" fill="none" stroke={color} strokeWidth="0.75" />
      <circle cx="100" cy="100" r="58" fill="none" stroke={color} strokeWidth="0.75" />
      <text fill={color} fontSize="13" letterSpacing="3.2" style={{ fontFamily: "var(--font-fragment), monospace" }}>
        <textPath href={`#${id}-p`} textLength={2 * Math.PI * 74 - 6} lengthAdjust="spacing">
          {ring.toUpperCase()}
        </textPath>
      </text>
      <g transform="translate(68 68) scale(0.64)" fill="none" stroke={color} strokeWidth="2.6" strokeLinejoin="round">
        {STRANDS.map((d, i) => (
          <path key={i} d={d} />
        ))}
      </g>
    </svg>
  );
}
