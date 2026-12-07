import { ART, artSvg, type ArtName } from "@/lib/art";

// Prerendered guilloche artworks: /art/<name>.svg
export const dynamicParams = false;

export function generateStaticParams() {
  return Object.keys(ART).map((name) => ({ name: `${name}.svg` }));
}

export async function GET(_req: Request, { params }: { params: Promise<{ name: string }> }) {
  const { name } = await params;
  const key = name.replace(/\.svg$/, "");
  if (!name.endsWith(".svg") || !(key in ART)) return new Response("Not found", { status: 404 });
  return new Response(artSvg(key as ArtName), {
    headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400, stale-while-revalidate=604800" },
  });
}
