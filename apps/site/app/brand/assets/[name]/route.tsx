import { BRAND_IMAGES, renderBrandImage, type BrandImageName } from "@/lib/brand-images";

// Brand PNGs (X avatar and header, Pons token image, social image), rendered from the same code as the site.
export const dynamicParams = false;

export function generateStaticParams() {
  return Object.keys(BRAND_IMAGES).map((name) => ({ name }));
}

export async function GET(_req: Request, { params }: { params: Promise<{ name: string }> }) {
  const { name } = await params;
  if (!(name in BRAND_IMAGES)) return new Response("Not found", { status: 404 });
  return renderBrandImage(name as BrandImageName);
}
