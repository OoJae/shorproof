import { ImageResponse } from "next/og";
import { EXPOSURE as E, day, pct, usd } from "@/lib/exposure";
import { C, markImage, ogFonts, sealImage, wordmarkImage } from "@/lib/og";
import { WORDMARK_SMALL_ASPECT } from "@/lib/wordmark";

export const size = { width: 1200, height: 630 };
export const contentType = "image/png";
export const alt = "Shorproof Quantum Exposure Report";

export default async function Image() {
  const fonts = await ogFonts();
  const wmH = 18;
  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", position: "relative", background: C.onyx }}>
        <img
          src={sealImage({ kind: "rosette", strands: 40, stroke: C.copper, width: 0.12, opacity: 0.35, projection: {} })}
          width={760}
          height={760}
          style={{ position: "absolute", left: 640, top: -65 }}
          alt=""
        />
        <div style={{ position: "absolute", left: 64, top: 58, right: 64, display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div style={{ display: "flex", alignItems: "center" }}>
            <img src={markImage()} width={30} height={30} alt="" />
            <img src={wordmarkImage({ small: true })} width={Math.round(wmH * WORDMARK_SMALL_ASPECT)} height={wmH} style={{ marginLeft: 14 }} alt="" />
          </div>
          <div style={{ fontFamily: "Fragment", fontSize: 18, letterSpacing: 3.5, color: C.ash }}>QUANTUM EXPOSURE REPORT</div>
        </div>
        <div style={{ position: "absolute", left: 64, bottom: 64, right: 64, display: "flex", flexDirection: "column" }}>
          <div style={{ fontFamily: "Fragment", fontSize: 22, letterSpacing: 3, color: C.ash }}>{`ROBINHOOD CHAIN · ${day(E.generatedAt).toUpperCase()}`}</div>
          <div style={{ marginTop: 10, fontFamily: "Bodoni", fontSize: 168, lineHeight: 1, letterSpacing: -5, color: C.bone }}>{pct(E.exposedShare)}</div>
          <div style={{ marginTop: 14, fontFamily: "Bodoni", fontStyle: "italic", fontSize: 44, lineHeight: 1.15, color: C.copper, maxWidth: 1000 }}>
            of the value in stock tokens held by wallets sits behind an exposed public key.
          </div>
          <div style={{ marginTop: 30, display: "flex", justifyContent: "space-between", fontFamily: "Instrument", fontSize: 24, color: C.ash }}>
            <div>{`${usd(E.byStatus.exposed.usd)} of ${usd(E.eoaUsd)} held by wallets. Contracts left out.`}</div>
            <div style={{ color: C.bone }}>shorproof.dev/exposure</div>
          </div>
        </div>
      </div>
    ),
    { ...size, fonts },
  );
}
