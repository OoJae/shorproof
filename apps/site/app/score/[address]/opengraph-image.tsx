import { ImageResponse } from "next/og";
import { formatUsd, shortAddress } from "@shorproof/qscore";
import { getScore, resolveTarget } from "@/lib/score-cache";

export const size = { width: 1200, height: 630 };
export const contentType = "image/png";
export const alt = "Shorproof Q-Score";

const palette = {
  exposed: { accent: "#ff5a5f", label: "NOT SHORPROOF" },
  "not-observed": { accent: "#f5b544", label: "NOT SHORPROOF (YET)" },
  contract: { accent: "#8b7cff", label: "ONLY AS STRONG AS ITS SIGNERS" },
} as const;

export default async function Image({ params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  const resolved = await resolveTarget(address);
  const r = resolved ? await getScore(resolved).catch(() => null) : null;

  const p = r ? palette[r.status] : palette["not-observed"];
  const line =
    r == null
      ? "Check your wallet's quantum exposure"
      : r.status === "exposed"
        ? r.totalUsd > 0
          ? `${formatUsd(r.totalUsd)} behind an exposed key`
          : "Public key already exposed on-chain"
        : r.status === "contract"
          ? `${formatUsd(r.totalUsd)} held by a contract`
          : "Key not seen on-chain, but it's not protected";

  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          padding: 64,
          background: "#07070b",
          backgroundImage:
            "linear-gradient(rgba(139,124,255,0.10) 1px, transparent 1px), linear-gradient(90deg, rgba(139,124,255,0.10) 1px, transparent 1px)",
          backgroundSize: "40px 40px",
          color: "#ecebf5",
          fontFamily: "monospace",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 28, letterSpacing: 8 }}>
          <div style={{ display: "flex" }}>
            SHOR<span style={{ color: "#8b7cff" }}>PROOF</span>
          </div>
          <div style={{ color: "#9a98b3", fontSize: 24 }}>Q-SCORE</div>
        </div>
        <div style={{ display: "flex", flexDirection: "column" }}>
          <div style={{ color: p.accent, fontSize: 30, letterSpacing: 6 }}>{r ? shortAddress(r.address) : ""}</div>
          <div style={{ fontSize: 92, fontWeight: 800, color: p.accent, marginTop: 12, lineHeight: 1 }}>{p.label}</div>
          <div style={{ fontSize: 46, marginTop: 24 }}>{line}</div>
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 26, color: "#9a98b3" }}>
          <div>Every “private” trade is a time capsule. Q-Day opens it.</div>
          <div style={{ color: "#ecebf5" }}>Is yours Shorproof?</div>
        </div>
      </div>
    ),
    size,
  );
}
