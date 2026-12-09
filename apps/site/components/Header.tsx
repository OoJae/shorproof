"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Mark } from "@/components/brand/Mark";
import { Wordmark } from "@/components/brand/Wordmark";
import { getLenis } from "@/lib/lenis";

const NAV = [
  { href: "/#qscore", label: "Q-Score" },
  { href: "/exposure", label: "Exposure report" },
  { href: "/claims", label: "Honest claims" },
  { href: "/testnet", label: "Testnet" },
  { href: "/brand", label: "Brand" },
];

export function Header({ xHandle }: { xHandle: string }) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [solid, setSolid] = useState(false);
  const last = useRef(0);
  const menuBtn = useRef<HTMLButtonElement>(null);

  // Hide on scroll down, show on scroll up (transform only).
  useEffect(() => {
    const onScroll = () => {
      const y = window.scrollY;
      setSolid(y > 24);
      if (!open) setHidden(y > 160 && y > last.current + 4 ? true : y < last.current - 4 ? false : hidden);
      last.current = y;
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [open, hidden]);

  // Close the menu on navigation.
  useEffect(() => setOpen(false), [pathname]);

  // Lock scroll and wire Escape while the menu is open.
  useEffect(() => {
    if (!open) return;
    const lenis = getLenis();
    lenis?.stop();
    document.documentElement.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        menuBtn.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      lenis?.start();
      document.documentElement.style.overflow = "";
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const isActive = (href: string) => (href.startsWith("/#") ? false : pathname === href || pathname.startsWith(href + "/"));

  return (
    // The bar moves with transform; the menu overlay is its sibling so the transform
    // can't become the overlay's containing block.
    <header className="fixed inset-x-0 top-0 z-50">
      <div
        className={`relative z-10 transition-transform duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] ${
          hidden && !open ? "-translate-y-full" : "translate-y-0"
        }`}
      >
      <div
        className={`pointer-events-none absolute inset-0 -z-10 border-b bg-onyx/80 backdrop-blur-md transition-opacity duration-500 ${
          solid && !open ? "border-rule opacity-100" : "border-transparent opacity-0"
        }`}
      />
      <nav className="wrap flex h-16 items-center justify-between sm:h-[4.5rem]" aria-label="Main">
        <Link href="/" className="group flex items-center gap-3 text-bone" aria-label="Shorproof home">
          <Mark className="h-7 w-7 transition-transform duration-700 ease-[cubic-bezier(0.16,1,0.3,1)] group-hover:rotate-90" />
          <Wordmark small className="h-[0.78rem] w-auto sm:h-[0.85rem]" title="" />
        </Link>

        <ul className="hidden items-center gap-8 text-sm md:flex">
          {NAV.map((n) => (
            <li key={n.href}>
              <Link
                href={n.href}
                aria-current={isActive(n.href) ? "page" : undefined}
                className="relative py-2 text-ash transition-colors duration-300 hover:text-bone aria-[current=page]:text-bone"
              >
                {n.label}
                <span
                  aria-hidden
                  className={`absolute inset-x-0 -bottom-0.5 h-px origin-left bg-copper transition-transform duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] ${
                    isActive(n.href) ? "scale-x-100" : "scale-x-0"
                  }`}
                />
              </Link>
            </li>
          ))}
          <li>
            <a href={`https://x.com/${xHandle}`} target="_blank" rel="noreferrer" className="btn btn-ghost !min-h-10 !px-4 text-sm">
              Follow the build <span className="arrow" aria-hidden>↗</span>
            </a>
          </li>
        </ul>

        <button
          ref={menuBtn}
          type="button"
          className="relative -mr-2 flex h-11 w-11 items-center justify-center md:hidden"
          aria-expanded={open}
          aria-controls="mobile-menu"
          aria-label={open ? "Close menu" : "Open menu"}
          onClick={() => setOpen((o) => !o)}
        >
          <span
            aria-hidden
            className={`absolute h-px w-6 bg-bone transition-transform duration-500 ease-[cubic-bezier(0.65,0,0.35,1)] ${
              open ? "rotate-45" : "-translate-y-[4px]"
            }`}
          />
          <span
            aria-hidden
            className={`absolute h-px w-6 bg-bone transition-transform duration-500 ease-[cubic-bezier(0.65,0,0.35,1)] ${
              open ? "-rotate-45" : "translate-y-[4px]"
            }`}
          />
        </button>
      </nav>
      </div>

      {/* Mobile menu: full-screen, links rise in a stagger. */}
      <div
        id="mobile-menu"
        className={`fixed inset-0 z-0 bg-onyx transition-opacity duration-500 ease-[cubic-bezier(0.65,0,0.35,1)] md:hidden ${
          open ? "opacity-100" : "pointer-events-none opacity-0"
        }`}
        inert={!open}
      >
        <div className="wrap flex h-full flex-col justify-between pb-10 pt-28">
          <ul className="space-y-1">
            {[{ href: "/", label: "Home" }, ...NAV].map((n, i) => (
              <li key={n.href} className="overflow-hidden">
                <Link
                  href={n.href}
                  onClick={() => setOpen(false)}
                  className="serif block py-1 text-[2.75rem] leading-[1.1] transition-transform duration-700 ease-[cubic-bezier(0.16,1,0.3,1)]"
                  style={{ transform: open ? "translateY(0)" : "translateY(110%)", transitionDelay: open ? `${0.08 + i * 0.06}s` : "0s" }}
                >
                  {n.label}
                </Link>
              </li>
            ))}
          </ul>
          <div className="space-y-4">
            <a href={`https://x.com/${xHandle}`} target="_blank" rel="noreferrer" className="btn btn-primary w-full">
              Follow the build on X <span className="arrow" aria-hidden>↗</span>
            </a>
            <p className="kicker">Testnet · unaudited · not affiliated with Robinhood</p>
          </div>
        </div>
      </div>
    </header>
  );
}
