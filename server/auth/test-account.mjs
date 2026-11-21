/**
 * A signed-in Premium test account, for the browser run on a site that signs people in for real
 * (staging). It makes or finds the account, gives it Premium and the account consents a sign-up records,
 * starts a session the way an emailed link does, and prints what the run needs:
 *
 *   APP_ORIGIN=https://praxis-staging.up.railway.app DATABASE_URL=... npm run e2e:account
 *   -> E2E_SESSION=<cookie value> E2E_ACCOUNT_ID=<user id> E2E_ACCOUNT_EMAIL=<address>
 *
 * then REAL_SIGN_IN=1 BASE_URL=<APP_ORIGIN> E2E_SESSION=... E2E_ACCOUNT_ID=... E2E_ACCOUNT_EMAIL=... npm run e2e
 *
 * It refuses any site that isn't local or staging (testAccountAllowed): it never makes accounts on
 * production. The address is on praxis-test.example, which receives no mail. The session lasts
 * SESSION_DAYS; signing out of it, or running this again, is harmless.
 */
import pg from "pg";
import { ACCOUNT_CONSENTS } from "../../src/shared/consents.mjs";
import { newId } from "./magic-link.mjs";
import { createSessions } from "./sessions.mjs";

export const TEST_ACCOUNT_EMAIL = "e2e-premium@praxis-test.example";

/** Only a local site or one whose host names staging. */
export function testAccountAllowed(origin) {
  let host;
  try {
    host = new URL(origin).hostname;
  } catch {
    return false;
  }
  return host === "localhost" || host === "127.0.0.1" || /(^|[.-])staging([.-]|$)/.test(host);
}

/** Makes or finds the account, with Premium and the current consents, and starts a session for it. */
export async function makeTestAccount(pool, { email = TEST_ACCOUNT_EMAIL } = {}) {
  const client = await pool.connect();
  let user;
  try {
    await client.query("BEGIN");
    const found = await client.query("SELECT user_id FROM users WHERE lower(email) = $1", [email]);
    const id = found.rows[0]?.user_id ?? newId("user");
    if (found.rows.length) await client.query("UPDATE users SET premium = true, updated_at = now() WHERE user_id = $1", [id]);
    else await client.query("INSERT INTO users (user_id, email, premium) VALUES ($1, $2, true)", [id, email]);
    for (const { category, version } of ACCOUNT_CONSENTS) {
      await client.query(
        `INSERT INTO consents (consent_id, owner_user_id, owner_anonymous_session_id, category, version, granted_at)
         SELECT $1, $2, 'anon_e2e_account', $3, $4, now()
         WHERE NOT EXISTS (SELECT 1 FROM consents WHERE owner_user_id = $2 AND category = $3 AND version = $4 AND withdrawn_at IS NULL)`,
        [newId("consent"), id, category, version],
      );
    }
    await client.query("COMMIT");
    user = { id, email };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
  const session = await createSessions(pool).start(user.id);
  return { ...user, session };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const origin = (process.env.APP_ORIGIN ?? "").trim();
  if (!testAccountAllowed(origin)) {
    console.error(`APP_ORIGIN "${origin}" isn't a local or staging site. The test account is made only there, never on production.`);
    process.exit(2);
  }
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is needed: the database of the site in APP_ORIGIN.");
    process.exit(2);
  }
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const a = await makeTestAccount(pool);
    console.log(`E2E_SESSION=${a.session} E2E_ACCOUNT_ID=${a.id} E2E_ACCOUNT_EMAIL=${a.email}`);
  } finally {
    await pool.end();
  }
}
