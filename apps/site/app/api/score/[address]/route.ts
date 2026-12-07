import { getScore, resolveTarget } from "@/lib/score-cache";

export const dynamic = "force-dynamic";

/** Public JSON API (used by the MCP server and anyone building on Q-Score). No logging. */
export async function GET(_req: Request, { params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  const resolved = await resolveTarget(address);
  if (!resolved) return Response.json({ error: "invalid address or unresolvable ENS name" }, { status: 400 });
  try {
    const r = await getScore(resolved);
    return Response.json(r, {
      headers: { "cache-control": "public, max-age=60", "access-control-allow-origin": "*" },
    });
  } catch {
    return Response.json({ error: "upstream RPC unavailable, try again" }, { status: 502 });
  }
}
