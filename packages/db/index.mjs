/**
 * @vesto/db — RLS-Enforced PostgreSQL / Supabase Cloud Transaction Executor
 *
 * REGOLA CRITICA DI SICUREZZA:
 * - Su Supabase Cloud (o PostgreSQL locale), ogni transazione esegue `SET LOCAL ROLE`
 *   verso il ruolo privo di privilegi `authenticated` (su Supabase) o `vesto_app_rls` (`NOBYPASSRLS`),
 *   iniettando esclusivamente i claim JWT (`request.jwt.claim.sub`, `request.jwt.claims`)
 *   e l'header dispositivo (`x-vesto-device-id`).
 * - Nessuna `service_role` viene mai esposta ai client Web, Desktop Tauri o Mobile Capacitor,
 *   e anche lato BFF/Server ogni query passa attraverso `FORCE ROW LEVEL SECURITY`.
 */

import pg from "pg";

const { Pool } = pg;

export function resolveDbConnectionConfig(rawUrl) {
  const connectionString =
    rawUrl ||
    process.env.VESTO_RLS_DATABASE_URL ||
    process.env.SUPABASE_DB_URL ||
    process.env.VESTO_ADMIN_DATABASE_URL ||
    "postgresql://vesto_app_rls:vesto_app_rls_local@127.0.0.1:5432/vesto";

  const isLocal =
    connectionString.includes("127.0.0.1") ||
    connectionString.includes("localhost");

  return {
    connectionString,
    ssl: isLocal ? false : { rejectUnauthorized: false },
  };
}

export const rlsPool = new Pool({
  ...resolveDbConnectionConfig(),
  max: 20,
  idleTimeoutMillis: 30000,
});

let detectedRlsRole = null;

async function ensureRlsRoleDetected(client) {
  if (detectedRlsRole) return detectedRlsRole;
  // Su Supabase esiste nativamente il ruolo `authenticated` (NOBYPASSRLS);
  // su PostgreSQL standalone usiamo `vesto_app_rls` (NOBYPASSRLS).
  const r = await client.query(`
    SELECT rolname
    FROM pg_roles
    WHERE rolname IN ('vesto_app_rls', 'authenticated')
      AND rolbypassrls = false
    ORDER BY CASE WHEN rolname = 'authenticated' THEN 0 ELSE 1 END
    LIMIT 1
  `);
  detectedRlsRole = r.rowCount > 0 ? r.rows[0].rolname : null;
  return detectedRlsRole;
}

/**
 * Esegue una funzione all'interno di una transazione PostgreSQL/Supabase vincolata
 * dalla FORCE ROW LEVEL SECURITY del chiamante.
 */
export async function withRlsTransaction(authContext, fn) {
  const { userId, tenantId = null, deviceId = null, readOnly = false } = authContext || {};
  if (!userId) {
    throw new Error("AUTH_REQUIRED: userId obbligatorio per aprire una sessione RLS");
  }

  const client = await rlsPool.connect();
  try {
    const targetRole = await ensureRlsRoleDetected(client);
    await client.query("BEGIN");
    if (readOnly) {
      await client.query("SET TRANSACTION READ ONLY");
    }

    // Se la connessione pool usa `postgres` (es. Supabase pooler), de-escala immediatamente
    // per l'intera transazione al ruolo NOBYPASSRLS (`authenticated` o `vesto_app_rls`)!
    if (targetRole) {
      await client.query(`SET LOCAL ROLE ${ pg.escapeIdentifier(targetRole) }`);
    }

    const jwtClaims = JSON.stringify({
      sub: userId,
      role: targetRole || "authenticated",
      app_metadata: tenantId ? { active_tenant_id: tenantId } : {},
    });
    const headers = deviceId ? JSON.stringify({ "x-vesto-device-id": deviceId }) : "{}";

    await client.query(
      `SELECT
         set_config('request.jwt.claim.sub', $1, true),
         set_config('request.jwt.claim.role', $2, true),
         set_config('request.jwt.claims', $3, true),
         set_config('request.headers', $4, true),
         set_config('app.current_tenant_id', $5, true)`,
      [userId, targetRole || "authenticated", jwtClaims, headers, tenantId || ""]
    );

    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
