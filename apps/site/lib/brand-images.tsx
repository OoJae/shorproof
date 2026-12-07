import "server-only";
import { ImageResponse } from "next/og";
import { C, markImage, ogFonts, sealImage, wordmarkImage } from "@/lib/og";
import { WORDMARK_ASPECT, WORDMARK_SMALL_ASPECT } from "@/lib/wordmark";

export const BRAND_IMAGES = {
  "og.png": { width: 1200, height: 630, label: "Social image", use: "Link previews (1200×630)" },
  "x-avatar.png": { width: 400, height: 400, label: "X avatar", use: "Profile picture (400×400)" },
  "x-header.png": { width: 1500, height: 500, label: "X header", use: "Profile banner (1500×500)" },
  "token.png": { width: 1000, height: 1000, label: "Token image", use: "Pons launch form, wallets (1000×1000)" },
  "seal.png": { width: 1000, height: 1000, label: "Seal poster", use: "The 3D lattice seal, for posts (1000×1000)" },
  "mark.png": { width: 1024, height: 1024, label: "Mark", use: "Transparent PNG of the mark (1024×1024)" },
} as const;
export type BrandImageName = keyof typeof BRAND_IMAGES;

const HYPHEN_BOTTOM = 28; // px above the span bottom; tuned by eye against the 44 px italic

export async function renderBrandImage(name: BrandImageName) {
  const { width, height } = BRAND_IMAGES[name];
  const fonts = await ogFonts();
  const opts = { width, height, fonts };

  if (name === "mark.png") {
    return new ImageResponse(
      (
        <div style={{ width: "100%", height: "100%", display: "flex" }}>
          <img src={markImage()} width={width} height={height} alt="" />
        </div>
      ),
      opts,
    );
  }

  if (name === "x-avatar.png") {
    return new ImageResponse(
      (
        <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", background: C.onyx }}>
          <img src={markImage()} width={250} height={250} alt="" />
        </div>
      ),
      opts,
    );
  }

  if (name === "token.png") {
    // Same mark as the avatar, so the token reads as Shorproof even at wallet-icon size.
    return new ImageResponse(
      (
        <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", background: C.onyx }}>
          <img src={markImage()} width={640} height={640} alt="" />
        </div>
      ),
      opts,
    );
  }

  if (name === "seal.png") {
    return new ImageResponse(
      (
        <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", background: C.onyx }}>
          <img src={sealImage({ strands: 48, samples: 600, width: 0.1, opacity: 0.7 })} width={940} height={940} alt="" />
        </div>
      ),
      opts,
    );
  }

  if (name === "x-header.png") {
    const wmH = 46;
    return new ImageResponse(
      (
        <div style={{ width: "100%", height: "100%", display: "flex", background: C.onyx, position: "relative" }}>
          <img src={sealImage({ strands: 44, width: 0.12, opacity: 0.6 })} width={760} height={760} style={{ position: "absolute", right: -230, top: -130 }} alt="" />
          <div style={{ position: "absolute", left: 110, top: 140, display: "flex", flexDirection: "column" }}>
            <img src={wordmarkImage()} width={Math.round(wmH * WORDMARK_ASPECT)} height={wmH} alt="" />
            {/* The display cut's hyphen is a 4/2000 em hairline, invisible at 44 px: draw it. */}
            <div style={{ marginTop: 30, display: "flex", alignItems: "flex-end", fontFamily: "Bodoni", fontStyle: "italic", fontSize: 44, color: C.bone }}>
              <span>Private trades that outlive Q</span>
              <span style={{ display: "flex", position: "relative", width: 16, height: 44 }}>
                <span style={{ position: "absolute", left: 4, bottom: HYPHEN_BOTTOM, width: 10, height: 1.6, background: C.bone }} />
              </span>
              <span>Day.</span>
            </div>
            <div style={{ marginTop: 26, fontFamily: "Fragment", fontSize: 17, letterSpacing: 3, color: C.ash }}>
              QUANTUM-PRIVATE TRADING · BUILT ON ROBINHOOD CHAIN
            </div>
          </div>
        </div>
      ),
      opts,
    );
  }

  // og.png: the default link preview.
  const wmH = 20;
  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", background: C.onyx, position: "relative" }}>
        <img src={sealImage({ strands: 44, width: 0.12, opacity: 0.6 })} width={720} height={720} style={{ position: "absolute", left: 700, top: -45 }} alt="" />
        <div style={{ position: "absolute", left: 64, top: 60, display: "flex", alignItems: "center" }}>
          <img src={markImage()} width={34} height={34} alt="" />
          <img src={wordmarkImage({ small: true })} width={Math.round(wmH * WORDMARK_SMALL_ASPECT)} height={wmH} style={{ marginLeft: 16 }} alt="" />
        </div>
        <div style={{ position: "absolute", left: 64, bottom: 70, display: "flex", flexDirection: "column" }}>
          <div style={{ fontFamily: "Fragment", fontSize: 18, letterSpacing: 3.5, color: C.ash }}>QUANTUM-PRIVATE TRADING · ROBINHOOD CHAIN</div>
          <div style={{ marginTop: 22, display: "flex", flexDirection: "column", fontFamily: "Bodoni", fontSize: 104, lineHeight: 0.95, letterSpacing: -3, color: C.bone }}>
            <div>Private trades</div>
            <div>that outlive</div>
            <div style={{ fontStyle: "italic", color: C.copper }}>Q-Day.</div>
          </div>
        </div>
      </div>
    ),
    opts,
  );
}
