"use client";

import Lenis from "lenis";
import { usePathname } from "next/navigation";
import { useEffect } from "react";
import { getLenis, prefersReducedMotion, setLenis } from "@/lib/lenis";

/**
 * Site-wide motion: Lenis smooth scroll (lerp 0.1) and once-only scroll reveals for [data-reveal].
 * Under prefers-reduced-motion neither runs, and CSS shows everything immediately.
 */
export function Motion() {
  const pathname = usePathname();

  useEffect(() => {
    if (prefersReducedMotion()) return;
    const lenis = new Lenis({ lerp: 0.1, autoRaf: true, anchors: { offset: -72 }, stopInertiaOnNavigate: true });
    setLenis(lenis);
    return () => {
      lenis.destroy();
      setLenis(null);
    };
  }, []);

  useEffect(() => {
    // New page: start at the top unless we're heading to an anchor.
    if (!window.location.hash) getLenis()?.scrollTo(0, { immediate: true, force: true });

    const io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          e.target.setAttribute("data-in", "");
          io.unobserve(e.target);
        }
      },
      { rootMargin: "0px 0px -10% 0px", threshold: 0.01 },
    );
    const scan = () => document.querySelectorAll("[data-reveal]:not([data-in])").forEach((el) => io.observe(el));
    scan();
    // Streamed or late content (e.g. score results) gets picked up too.
    const mo = new MutationObserver(scan);
    const main = document.getElementById("main");
    if (main) mo.observe(main, { childList: true, subtree: true });
    return () => {
      io.disconnect();
      mo.disconnect();
    };
  }, [pathname]);

  return null;
}
