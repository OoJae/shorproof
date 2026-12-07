import type { Metadata } from "next";
import { Space_Grotesk, JetBrains_Mono } from "next/font/google";
import Link from "next/link";
import { DISCLAIMER, SITE_URL, X_HANDLE } from "@/lib/site";
import "./globals.css";

const grotesk = Space_Grotesk({ subsets: ["latin"], variable: "--font-grotesk" });
const jetbrains = JetBrains_Mono({ subsets: ["latin"], variable: "--font-jetbrains" });

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: { default: "Shorproof — private trades that outlive Q-Day", template: "%s · Shorproof" },
  description:
    "Every 'private' trade on-chain is a time capsule. Q-Day opens it. Shorproof is quantum-private trading for stock tokens and ETH on Robinhood Chain.",
  openGraph: { siteName: "Shorproof", type: "website" },
  twitter: { card: "summary_large_image", site: `@${X_HANDLE}` },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${grotesk.variable} ${jetbrains.variable}`}>
      <body className="min-h-screen font-sans antialiased">
        <header className="sticky top-0 z-20 border-b border-line/60 bg-void/80 backdrop-blur">
          <nav className="mx-auto flex max-w-6xl items-center justify-between px-5 py-4">
            <Link href="/" className="font-mono text-sm font-bold tracking-[0.3em]">
              SHOR<span className="text-lattice">PROOF</span>
            </Link>
            <div className="flex items-center gap-6 text-sm text-mute">
              <Link href="/#qscore" className="hover:text-ink">Q-Score</Link>
              <Link href="/claims" className="hover:text-ink">Honest claims</Link>
              <Link href="/testnet" className="hover:text-ink">Testnet</Link>
              <a href={`https://x.com/${X_HANDLE}`} target="_blank" rel="noreferrer" className="hover:text-ink">
                Follow the build ↗
              </a>
            </div>
          </nav>
        </header>
        <main>{children}</main>
        <footer className="mt-24 border-t border-line/60">
          <div className="mx-auto max-w-6xl px-5 py-10 text-xs leading-relaxed text-mute">
            <p className="font-mono tracking-widest text-ink/70">SHORPROOF · BUILT ON ROBINHOOD CHAIN · BUILT IN PUBLIC</p>
            <p className="mt-3 max-w-3xl">{DISCLAIMER}</p>
          </div>
        </footer>
      </body>
    </html>
  );
}
