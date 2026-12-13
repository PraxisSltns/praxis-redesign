/**
 * Whether a look may offer See it on me (src/core/tryonReady.ts). The server's answer is read once per visit
 * and shared. With the on-device mock try-on (VITE_TRYON_ADAPTER=mock) every look may be tried, as before:
 * nothing is cut out or sent there.
 */
import { useEffect, useState } from "react";
import type { OutfitRecommendation } from "../../core/contracts";
import { loadReadiness, lookTryOnReady, NOT_CONNECTED, type Readiness } from "../../core/tryonReady";

let shared: Promise<Readiness> | null = null;
/** The visit's answer; `fresh` asks again (after he checks a wardrobe piece). */
export function readiness(fresh = false): Promise<Readiness> {
  if (!shared || fresh) shared = loadReadiness();
  return shared;
}

export function useTryOnReadiness(look: OutfitRecommendation | null, engine: boolean): boolean {
  const [known, setKnown] = useState<Readiness>(NOT_CONNECTED);
  useEffect(() => {
    if (!engine) return;
    let live = true;
    void readiness().then((r) => live && setKnown(r));
    return () => {
      live = false;
    };
  }, [engine]);
  if (!engine) return true;
  return look ? lookTryOnReady(look, known) : false;
}
