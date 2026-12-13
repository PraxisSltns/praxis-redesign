/**
 * GET /api/garments/ready: what is try-on ready, for the recommender (src/core/tryonReady.ts).
 *   { reference: [ids], wardrobe: [{ wardrobeItemId, ready, slot, layer, reason }] }
 * The library's ready pieces for everyone; his own pieces' checks only for him. Retailer pieces carry
 * their own answer in product matching (server/providers/catalogue.mjs, tryOnReady). Never a picture.
 */
import { db } from "../db.mjs";
import { createSessions } from "../auth/sessions.mjs";
import { garmentStore } from "./garment-store.mjs";

let sessions = null;
async function accountFor(req) {
  const pool = db();
  if (!pool) return null;
  sessions ??= createSessions(pool);
  return sessions.user(req).catch(() => null);
}
function visitorAddress(req) {
  const fwd = req.headers["x-forwarded-for"];
  const last = typeof fwd === "string" ? fwd.split(",").pop().trim() : "";
  return last || req.socket?.remoteAddress || "unknown";
}

/** Answers /api/garments/ready; false for any other path. `options.garments` and `options.who` are for tests. */
export async function handleGarments(req, res, options = {}) {
  if ((req.url ?? "").split("?")[0] !== "/api/garments/ready") return false;
  const json = (status, payload) => {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, no-store" });
    res.end(JSON.stringify(payload));
    return true;
  };
  if (req.method !== "GET") {
    res.writeHead(405, { Allow: "GET" });
    res.end();
    return true;
  }
  const garments = options.garments !== undefined ? options.garments : garmentStore();
  if (!garments) return json(200, { reference: [], wardrobe: [], connected: false });
  const account = options.who === undefined ? await accountFor(req) : null;
  const who = options.who ?? (account ? account.id : !garments.durable ? `visitor:${visitorAddress(req)}` : null);
  const mine = who ? await garments.store.wardrobe(who) : [];
  return json(200, {
    connected: true,
    reference: await garments.store.readyIds("reference"),
    wardrobe: mine.map((d) => ({ wardrobeItemId: d.pieceId, ready: d.ready, slot: d.slot, layer: d.layer, reason: d.reason })),
  });
}
