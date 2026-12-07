import type { ArtName } from "@/lib/art";

/** A prerendered guilloche artwork (decorative). */
export function Art({ name, className, eager = false }: { name: ArtName; className?: string; eager?: boolean }) {
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={`/art/${name}.svg`}
      alt=""
      aria-hidden
      width={100}
      height={100}
      loading={eager ? "eager" : "lazy"}
      decoding="async"
      draggable={false}
      className={className}
    />
  );
}
