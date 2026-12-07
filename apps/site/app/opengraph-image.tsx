import { renderBrandImage } from "@/lib/brand-images";

export const size = { width: 1200, height: 630 };
export const contentType = "image/png";
export const alt = "Shorproof: private trades that outlive Q-Day";

export default function Image() {
  return renderBrandImage("og.png");
}
