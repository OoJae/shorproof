import type { ButtonHTMLAttributes, ReactNode } from "react";

export function Button({
  variant = "primary",
  busy,
  children,
  className = "",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "ghost" | "danger"; busy?: boolean }) {
  const base =
    "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md px-4 py-2.5 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40";
  const styles = {
    primary: "bg-copper text-onyx hover:bg-[#e4864f]",
    ghost: "border border-rule text-bone hover:border-ash",
    danger: "border border-danger/60 text-danger hover:bg-danger/10",
  }[variant];
  return (
    <button className={`${base} ${styles} ${className}`} disabled={busy || rest.disabled} {...rest}>
      {busy && <span className="size-3 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden />}
      {children}
    </button>
  );
}

export function Card({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <section className={`rounded-xl border border-rule bg-graphite p-5 sm:p-6 ${className}`}>{children}</section>;
}

export function Notice({ tone = "info", children }: { tone?: "info" | "warn" | "error" | "ok"; children: ReactNode }) {
  const styles = {
    info: "border-rule text-ash",
    warn: "border-copper/50 text-bone",
    error: "border-danger/60 text-danger",
    ok: "border-bone/30 text-bone",
  }[tone];
  return (
    <div role={tone === "error" ? "alert" : "status"} className={`rounded-md border px-3.5 py-2.5 text-sm leading-relaxed ${styles}`}>
      {children}
    </div>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="block space-y-1.5">
      <span className="label">{label}</span>
      {children}
      {hint && <span className="block text-xs text-ash">{hint}</span>}
    </label>
  );
}

export function Seal({ size = 28 }: { size?: number }) {
  // The lattice seal, simplified: a circle of lattice points around a copper core.
  const pts = Array.from({ length: 12 }, (_, i) => {
    const a = (i / 12) * Math.PI * 2;
    return [16 + 11 * Math.cos(a), 16 + 11 * Math.sin(a)] as const;
  });
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden>
      <circle cx="16" cy="16" r="15" fill="none" stroke="currentColor" strokeOpacity="0.35" />
      {pts.map(([x, y], i) => (
        <circle key={i} cx={x} cy={y} r="1.1" fill="currentColor" />
      ))}
      <circle cx="16" cy="16" r="4" fill="var(--color-copper)" />
    </svg>
  );
}
