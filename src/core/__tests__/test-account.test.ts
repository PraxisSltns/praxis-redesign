/**
 * The staging browser run's Premium test account (server/auth/test-account.mjs): only on a local or
 * staging site, and once made it is signed in, with Premium and the account consents, like a real sign-up.
 * The account part runs when DATABASE_URL is set.
 */
import { describe, expect, it } from "vitest";
import { ACCOUNT_CONSENTS } from "../../shared/consents.mjs";
// @ts-expect-error plain JavaScript module
import { makeTestAccount, testAccountAllowed } from "../../../server/auth/test-account.mjs";
// @ts-expect-error plain JavaScript module
import { createSessions } from "../../../server/auth/sessions.mjs";

describe("where the test account may be made", () => {
  it("is local or staging only, never production", () => {
    for (const ok of ["http://localhost:3000", "http://127.0.0.1:4181", "https://praxis-staging.up.railway.app", "https://gateway-staging-e38e108b.up.railway.app"]) expect(testAccountAllowed(ok)).toBe(true);
    for (const no of ["https://trypraxis.ai", "https://www.trypraxis.ai", "https://praxis-redesign-production.up.railway.app", "https://notstaging.example", "", "staging"]) expect(testAccountAllowed(no)).toBe(false);
  });
});

describe.skipIf(!process.env.DATABASE_URL)("the test account", () => {
  it("is signed in with Premium and the current consents, and making it again keeps one account", async () => {
    // @ts-expect-error plain JavaScript module
    const { closeDb, db } = await import("../../../server/db.mjs");
    const pool = db();
    const email = `e2e-premium.${Date.now()}@praxis-test.example`;
    try {
      const first = await makeTestAccount(pool, { email });
      const again = await makeTestAccount(pool, { email });
      expect(again.id).toBe(first.id);
      expect(again.session).not.toBe(first.session);
      const req = { headers: { cookie: `praxis_session=${first.session}` } };
      expect(await createSessions(pool).user(req)).toMatchObject({ id: first.id, email, premium: true });
      const { rows } = await pool.query("SELECT category, version FROM consents WHERE owner_user_id = $1 AND withdrawn_at IS NULL ORDER BY category", [first.id]);
      expect(rows).toEqual(ACCOUNT_CONSENTS.map(({ category, version }) => ({ category, version })).sort((a, b) => a.category.localeCompare(b.category)));
      await pool.query("DELETE FROM users WHERE user_id = $1", [first.id]);
    } finally {
      await closeDb();
    }
  });
});
