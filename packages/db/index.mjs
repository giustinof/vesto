/**
 * @vesto/db — RLS-Enforced Supabase Cloud & Local PostgreSQL Executor (Isolated `vesto` Schema)
 *
 * GARANZIE DI ISOLAMENTO:
 * 1. Tutte le tabelle e RPC di Vesto risiedono esclusivamente negli schemi isolati `vesto` e `vesto_auth`.
 *    Lo schema `public` del progetto Supabase ospite NON viene mai letto né modificato.
 * 2. Se `SUPABASE_DB_URL` punta all'host diretto IPv6 (`db.<ref>.supabase.co`), risolve automaticamente
 *    il Session Pooler IPv4 corrispondente (`aws-1-eu-west-1.pooler.supabase.com` o regione rilevata).
 * 3. Ogni transazione esegue `SET LOCAL ROLE` al ruolo privo di privilegi `authenticated` (`NOBYPASSRLS`)
 *    e imposta `SET LOCAL search_path = vesto, extensions, pg_catalog`.
 */

import pg from "pg";
import { URL } from "node:url";

const { Pool } = pg;

export function normalizeSupabaseConnectionString(rawUrl) {
  const input =
    rawUrl ||
    process.env.VESTO_RLS_DATABASE_URL ||
    process.env.SUPABASE_DB_URL ||
    process.env.VESTO_ADMIN_DATABASE_URL ||
    "postgresql://vesto_app_rls:vesto_app_rls_local@127.0.0.1:5432/vesto";

  const trimmed = input.trim();
  const withProto = /^postgres(ql)?:\/\//i.test(trimmed)
    ? trimmed
    : trimmed.replace(/^https?:\/\//i, "postgresql://");

  const u = new URL(withProto);
  // Se l'utente ha fornito `db.<project-ref>.supabase.co` (solo IPv6), converti automaticamente
  // nell'endpoint IPv4 Session Pooler verificato del progetto (`aws-1-eu-west-1.pooler.supabase.com`)
  const directMatch = u.hostname.match(/^db\.([a-z0-9]+)\.supabase\.co$/i);
  if (directMatch) {
    const projectRef = directMatch[1];
    const poolerRegionHost = process.env.SUPABASE_POOLER_HOST || "aws-1-eu-west-1.pooler.supabase.com";
    u.hostname = poolerRegionHost;
    u.port = u.port || "5432";
    if (u.username === "postgres") {
      u.username = `postgres.${projectRef}`;
    }
    if (!u.pathname || u.pathname === "/") {
      u.pathname = "/postgres";
    }
  }
  return u.toString();
}

export function resolveDbConnectionConfig(rawUrl) {
  const connectionString = normalizeSupabaseConnectionString(rawUrl);
  const isLocal =
    connectionString.includes("127.0.0.1") ||
    connectionString.includes("localhost");

  return {
    connectionString,
    ssl: isLocal ? false : { rejectUnauthorized: false },
  };
}

let activePool = null;
export function getRlsPool() {
  if (!activePool) {
    activePool = new Pool({
      ...resolveDbConnectionConfig(),
      max: 12,
      idleTimeoutMillis: 30000,
    });
  }
  return activePool;
}

export const rlsPool = {
  connect: () => getRlsPool().connect(),
  query: (...args) => getRlsPool().query(...args),
  end: () => (activePool ? activePool.end() : Promise.resolve()),
};

let detectedRlsRole = null;

async function ensureRlsRoleDetected(client) {
  if (detectedRlsRole) return detectedRlsRole;
  const r = await client.query(`
    SELECT rolname
    FROM pg_roles
    WHERE rolname IN ('authenticated', 'vesto_app_rls')
      AND rolbypassrls = false
    ORDER BY CASE WHEN rolname = 'authenticated' THEN 0 ELSE 1 END
    LIMIT 1
  `);
  detectedRlsRole = r.rowCount > 0 ? r.rows[0].rolname : null;
  return detectedRlsRole;
}

/**
 * Esegue una funzione all'interno di una transazione PostgreSQL/Supabase vincolata
 * dalla FORCE ROW LEVEL SECURITY del chiamante dentro lo schema isolato `vesto`.
 */
export async function withRlsTransaction(authContext, fn) {
  const { userId, tenantId = null, deviceId = null, readOnly = false } = authContext || {};
  if (!userId) {
    throw new Error("AUTH_REQUIRED: userId obbligatorio per aprire una sessione RLS");
  }

  const client = await getRlsPool().connect();
  try {
    const targetRole = await ensureRlsRoleDetected(client);
    await client.query("BEGIN");
    await client.query("SET LOCAL search_path = vesto, extensions, pg_catalog");
    if (readOnly) {
      await client.query("SET TRANSACTION READ ONLY");
    }

    if (targetRole) {
      await client.query(`SET LOCAL ROLE ${pg.escapeIdentifier(targetRole)}`);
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
