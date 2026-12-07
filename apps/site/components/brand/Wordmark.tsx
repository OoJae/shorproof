import { WORDMARK_D, WORDMARK_SMALL_D, WORDMARK_SMALL_VIEWBOX, WORDMARK_VIEWBOX } from "@/lib/wordmark";

/**
 * SHORPROOF in Bodoni Moda caps, outlined to paths so it never waits on a font.
 * `small` is the text-optical-size cut for the header and anything under ~24 px tall.
 */
export function Wordmark({
  className,
  color = "currentColor",
  title = "Shorproof",
  small = false,
}: {
  className?: string;
  color?: string;
  title?: string;
  small?: boolean;
}) {
  return (
    <svg
      viewBox={small ? WORDMARK_SMALL_VIEWBOX : WORDMARK_VIEWBOX}
      className={className}
      role={title ? "img" : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title || undefined}
    >
      <path fill={color} d={small ? WORDMARK_SMALL_D : WORDMARK_D} />
    </svg>
  );
}
