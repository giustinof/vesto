/**
 * @vesto/db — RLS-Enforced PostgreSQL / Supabase Transaction Executor
 *
 * REGOLA CRITICA DI SICUREZZA:
 * Tutte le query applicative e le chiamate RPC vengono eseguite tramite il ruolo
 * `vesto_app_rls` (NOSUPERUSER, NOBYPASSRLS) iniettando nella transazione locale
 * (`SET LOCAL`) esclusivamente i claim JWT dell'utente autenticato (`sub`, `active_tenant_id`)
 * e l'header dispositivo (`x-vesto-device-id`).
 * Nessuna `service_role` viene mai esposta ai client Web, Desktop Tauri o Mobile Capacitor.
 */

import pg from "pg";

const { Pool } = pg;

const RLS_DATABASE_URL =
  process.env.VESTO_RLS_DATABASE_URL ||
  "postgresql://vesto_app_rls:vesto_app_rls_local@127.0.0.1:5432/vesto";

export const rlsPool = new Pool({
  connectionString: RLS_DATABASE_URL,
  max: 20,
  idleTimeoutMillis: 30000,
});

/**
 * Esegue una funzione all'interno di una transazione PostgreSQL vincolata
 * dalla FORCE ROW LEVEL SECURITY del chiamante.
 *
 * @param {object} authContext
 * @param {string} authContext.userId - UUID dell'utente autenticato (`request.jwt.claim.sub`)
 * @param {string|null} [authContext.tenantId] - UUID del tenant attivo (`app_metadata.active_tenant_id`)
 * @param {string|null} [authContext.deviceId] - UUID del dispositivo (`x-vesto-device-id`)
 * @param {boolean} [authContext.readOnly] - Se true, impone `SET TRANSACTION READ ONLY` (es. AI Assistant)
 * @param {(client: import('pg').PoolClient) => Promise<any>} fn
 */
export async function withRlsTransaction(authContext, fn) {
  const { userId, tenantId = null, deviceId = null, readOnly = false } = authContext || {};
  if (!userId) {
    throw new Error("AUTH_REQUIRED: userId obbligatorio per aprire una sessione RLS");
  }

  const client = await rlsPool.connect();
  try {
    await client.query("BEGIN");
    if (readOnly) {
      await client.query("SET TRANSACTION READ ONLY");
    }

    const jwtClaims = tenantId ? JSON.stringify({ app_metadata: { active_tenant_id: tenantId } }) : "{}";
    const headers = deviceId ? JSON.stringify({ "x-vesto-device-id": deviceId }) : "{}";

    await client.query(
      `SELECT
         set_config('request.jwt.claim.sub', $1, true),
         set_config('request.jwt.claims', $2, true),
         set_config('request.headers', $3, true),
         set_config('app.current_tenant_id', $4, true)`,
      [userId, jwtClaims, headers, tenantId || ""]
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
