/**
 * Which looks may offer See it on me: only those whose worn pieces are all try-on ready (checked and cut out
 * by the garment pipeline, server/engine/garments.mjs).
 *
 * The worn pieces are the ones the try-on must put on: the outermost top (a jacket over a shirt: the jacket),
 * the bottoms and the shoes. A shirt under a jacket doesn't count: it is put on first when it is ready, and
 * left off when it isn't. Belts and ties are never put on (agreed 2026-12-11). A look needs a top and bottoms
 * to be tried on at all.
 *
 * Where each piece's answer comes from:
 *   - a retailer's piece: its own product record (tryOnReady, from product matching);
 *   - a Praxis library piece, or a sample piece standing for one: GET /api/garments/ready (reference ids);
 *   - his own piece: the same answer, for his pieces only (wardrobe).
 */
import type { Garment, OutfitRecommendation } from "./contracts";
import type { TryOnPiece } from "./vision";
import { referencePiecesFor } from "../shared/references.mjs";
import { apiUrl } from "./config";

export interface Readiness {
  /** Whether the server answered; false: nothing is known, so nothing is offered. */
  connected: boolean;
  reference: ReadonlySet<string>;
  wardrobe: ReadonlyMap<string, { ready: boolean; reason: string | null }>;
}

export const NOT_CONNECTED: Readiness = { connected: false, reference: new Set(), wardrobe: new Map() };

/** The pieces the try-on puts on: the outermost top or tops, the bottoms and the shoes. */
export function wornPieces(look: Pick<OutfitRecommendation, "garments">): Garment[] {
  const tops = look.garments.filter((g) => g.slot === "top");
  const outer = tops.filter((g) => g.layer === "outer");
  return [...(outer.length ? outer : tops), ...look.garments.filter((g) => g.slot === "bottom" || g.slot === "shoes")];
}

/** The library pieces a garment stands for, with only the outermost top among them. */
function libraryIds(id: string): string[] {
  const pieces = referencePiecesFor(id);
  const outer = pieces.filter((p) => p.slot === "top" && p.layer === "outer");
  const worn = outer.length ? [...outer, ...pieces.filter((p) => p.slot !== "top")] : pieces;
  return worn.map((p) => p.id);
}

/** Whether one piece is try-on ready. */
export function pieceReady(g: Garment, r: Readiness): boolean {
  if (g.source === "wardrobe") return r.wardrobe.get(g.wardrobeItemId)?.ready === true;
  if (g.source === "retail" && g.product.tryOnReady === true) return true;
  const ids = libraryIds(g.source === "reference" ? g.referenceId : g.garmentId);
  return ids.length > 0 && ids.every((id) => r.reference.has(id));
}

/** Whether the look may offer See it on me. */
export function lookTryOnReady(look: Pick<OutfitRecommendation, "garments">, r: Readiness): boolean {
  if (!r.connected) return false;
  const worn = wornPieces(look);
  if (!worn.some((g) => g.slot === "top") || !worn.some((g) => g.slot === "bottom")) return false;
  return worn.every((g) => pieceReady(g, r));
}

/**
 * The look's pieces as the try-on job names them (server/engine/pipelines.mjs): his own by wardrobe id, a
 * retailer's ready piece by product id, and the rest by the library pieces they stand for. The shirt under a
 * jacket goes too: the job puts it on first when it is ready, and leaves it off when it isn't.
 */
export function tryOnPieces(look: Pick<OutfitRecommendation, "garments">): TryOnPiece[] {
  return look.garments.flatMap((g): TryOnPiece[] => {
    if (g.source === "wardrobe") return [{ source: "wardrobe", id: g.wardrobeItemId, slot: g.slot, layer: g.layer ?? null }];
    if (g.source === "retail" && g.product.tryOnReady === true) return [{ source: "retail", id: g.product.productId, slot: g.slot, layer: g.layer ?? null }];
    return referencePiecesFor(g.source === "reference" ? g.referenceId : g.garmentId).map((p) => ({ source: "reference" as const, id: p.id, slot: p.slot, layer: p.layer ?? null }));
  });
}

/** Reads the server's answer (GET /api/garments/ready). Any failure is "not connected": nothing offered. */
export async function loadReadiness(fetcher: typeof fetch = fetch): Promise<Readiness> {
  try {
    const res = await fetcher(apiUrl("/api/garments/ready"), { credentials: "include", headers: { Accept: "application/json" } });
    if (!res.ok) return NOT_CONNECTED;
    const body = await res.json();
    if (!body?.connected) return NOT_CONNECTED;
    const reference = new Set<string>((Array.isArray(body.reference) ? body.reference : []).filter((x: unknown): x is string => typeof x === "string"));
    const wardrobe = new Map<string, { ready: boolean; reason: string | null }>();
    for (const w of Array.isArray(body.wardrobe) ? body.wardrobe : []) {
      if (typeof w?.wardrobeItemId === "string") wardrobe.set(w.wardrobeItemId, { ready: w.ready === true, reason: typeof w.reason === "string" ? w.reason : null });
    }
    return { connected: true, reference, wardrobe };
  } catch {
    return NOT_CONNECTED;
  }
}
