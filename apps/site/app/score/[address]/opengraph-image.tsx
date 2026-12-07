import { ImageResponse } from "next/og";
import { formatUsd, shortAddress } from "@shorproof/qscore";
import { getScore, resolveTarget } from "@/lib/score-cache";
import { C, markImage, ogFonts, sealImage, wordmarkImage } from "@/lib/og";
import { WORDMARK_SMALL_ASPECT } from "@/lib/wordmark";

export const size = { width: 1200, height: 630 };
export const contentType = "image/png";
export const alt = "Shorproof Q-Score";

const look = {
  exposed: { accent: C.copper, label: "Not Shorproof." },
  "not-observed": { accent: C.bone, label: "Not Shorproof, yet." },
  contract: { accent: C.ash, label: "As strong as its signers." },
  keyless: { accent: C.ash, label: "No one holds this key." },
} as const;

export default async function Image({ params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  const resolved = await resolveTarget(address);
  const r = resolved ? await getScore(resolved).catch(() => null) : null;
  const fonts = await ogFonts();

  const p = r ? look[r.status] : look["not-observed"];
  const line =
    r == null
      ? "Check your wallet's quantum exposure."
      : r.status === "exposed"
        ? r.totalUsd > 0
          ? `${formatUsd(r.totalUsd)} behind an exposed key.`
          : "Public key already exposed on-chain."
        : r.status === "contract"
          ? `${formatUsd(r.totalUsd)} held by a contract.`
          : r.status === "keyless"
            ? r.totalUsd > 0
              ? `${formatUsd(r.totalUsd)} at an address no one controls.`
              : "A burn or system address."
            : "Key not seen on-chain, and not protected.";
  const wmH = 18;

  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", position: "relative", background: C.onyx }}>
        <img
          src={sealImage({ kind: "rosette", strands: 40, stroke: p.accent, width: 0.12, opacity: 0.35, projection: {} })}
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
          <div style={{ fontFamily: "Fragment", fontSize: 18, letterSpacing: 3.5, color: C.ash }}>Q-SCORE CERTIFICATE</div>
        </div>
        <div style={{ position: "absolute", left: 64, bottom: 64, right: 64, display: "flex", flexDirection: "column" }}>
          <div style={{ fontFamily: "Fragment", fontSize: 24, letterSpacing: 3, color: C.ash }}>{r ? shortAddress(r.address) : ""}</div>
          <div style={{ marginTop: 14, fontFamily: "Bodoni", fontSize: 104, lineHeight: 1, letterSpacing: -3, color: C.bone }}>{p.label}</div>
          <div style={{ marginTop: 12, fontFamily: "Bodoni", fontStyle: "italic", fontSize: 52, color: p.accent }}>{line}</div>
          <div style={{ marginTop: 34, display: "flex", justifyContent: "space-between", fontFamily: "Instrument", fontSize: 24, color: C.ash }}>
            <div>Every “private” trade is a time capsule. Q-Day opens it.</div>
            <div style={{ color: C.bone }}>Is yours Shorproof?</div>
          </div>
        </div>
      </div>
    ),
    { ...size, fonts },
  );
}
