import type { Metadata, Viewport } from "next";
import { Bodoni_Moda, Fragment_Mono, Instrument_Sans } from "next/font/google";
import Link from "next/link";
import { Header } from "@/components/Header";
import { Motion } from "@/components/motion/Motion";
import { Wordmark } from "@/components/brand/Wordmark";
import { DISCLAIMER, SITE_URL, X_HANDLE } from "@/lib/site";
import "lenis/dist/lenis.css";
import "./globals.css";

const bodoni = Bodoni_Moda({ subsets: ["latin"], style: ["normal", "italic"], axes: ["opsz"], variable: "--font-bodoni" });
const instrument = Instrument_Sans({ subsets: ["latin"], axes: ["wdth"], variable: "--font-instrument" });
const fragment = Fragment_Mono({ subsets: ["latin"], weight: "400", variable: "--font-fragment" });

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: { default: "Shorproof · Private trades that outlive Q-Day", template: "%s · Shorproof" },
  description:
    "Every private trade on-chain is a time capsule. Q-Day opens it. Shorproof is quantum-private trading for stock tokens and ETH, built on Robinhood Chain.",
  openGraph: { siteName: "Shorproof", type: "website" },
  twitter: { card: "summary_large_image", site: `@${X_HANDLE}` },
};

export const viewport: Viewport = {
  themeColor: "#0B0A09",
  colorScheme: "dark",
};

const footerNav = [
  { href: "/#qscore", label: "Q-Score" },
  { href: "/exposure", label: "Exposure report" },
  { href: "/claims", label: "Honest claims" },
  { href: "/testnet", label: "Testnet" },
  { href: "/treasury", label: "$SHOR treasury" },
  { href: "/brand", label: "Brand kit" },
];

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${bodoni.variable} ${instrument.variable} ${fragment.variable}`} suppressHydrationWarning>
      <head>
        {/* Reveal styles only hide content once we know JS will reveal it. */}
        <script dangerouslySetInnerHTML={{ __html: "document.documentElement.classList.add('js')" }} />
      </head>
      <body className="min-h-screen">
        <a
          href="#main"
          className="fixed left-4 top-4 z-[70] -translate-y-24 rounded-full bg-bone px-4 py-2 text-sm text-onyx focus:translate-y-0"
        >
          Skip to content
        </a>
        <Header xHandle={X_HANDLE} />
        <main id="main">{children}</main>

        <footer className="relative z-10 border-t border-rule bg-onyx">
          <div className="wrap pb-10 pt-20">
            <div className="grid grid-cols-12 gap-x-5 gap-y-10">
              <div className="col-span-12 md:col-span-5">
                <p className="serif text-3xl leading-tight sm:text-4xl">
                  Private trades that outlive <em>Q-Day.</em>
                </p>
              </div>
              <nav aria-label="Footer" className="col-span-6 md:col-span-3 md:col-start-7">
                <p className="kicker">Site</p>
                <ul className="mt-4 space-y-2">
                  {footerNav.map((n) => (
                    <li key={n.href}>
                      <Link href={n.href} className="text-bone/90 transition-colors hover:text-copper">
                        {n.label}
                      </Link>
                    </li>
                  ))}
                </ul>
              </nav>
              <div className="col-span-6 md:col-span-3">
                <p className="kicker">Follow</p>
                <ul className="mt-4 space-y-2">
                  <li>
                    <a href={`https://x.com/${X_HANDLE}`} target="_blank" rel="noreferrer" className="text-bone/90 transition-colors hover:text-copper">
                      X @{X_HANDLE} ↗
                    </a>
                  </li>
                </ul>
              </div>
            </div>

            <Wordmark className="mt-20 block h-auto w-full text-bone" title="Shorproof" />

            <div className="mt-8 grid grid-cols-12 gap-x-5 gap-y-4 border-t border-rule pt-6">
              <p className="kicker col-span-12 md:col-span-4">Built on Robinhood Chain · Built in public</p>
              <p className="col-span-12 text-xs leading-relaxed text-ash md:col-span-8">{DISCLAIMER}</p>
            </div>
          </div>
        </footer>

        <div className="grain" aria-hidden />
        <Motion />
      </body>
    </html>
  );
}
