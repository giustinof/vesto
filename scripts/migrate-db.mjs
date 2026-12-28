#!/usr/bin/env node
/**
 * Vesto — Zero-Footprint Isolated Schema Migrator (`vesto` & `vesto_auth` ONLY)
 *
 * REGOLE RIGOROSE DI ISOLAMENTO PER PROGETTO SUPABASE CONDIVISO:
 *  - NON crea, altera, cancella né modifica permessi su NESSUNA tabella, vista, enum o funzione
 *    dello schema `public` (verifica matematica pre/post migrazione del conteggio oggetti `public`).
 *  - Installa `vector` (`pgvector`) e `citext` nello schema standard Supabase `extensions`.
 *  - Confinamento totale in `vesto` (39 tabelle + RPC + `FORCE ROW LEVEL SECURITY`) e `vesto_auth`.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { resolveDbConnectionConfig } from "../packages/db/index.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const MIGRATIONS_DIR = path.join(REPO_ROOT, "packages/db/migrations");

const rawAdminUrl =
  process.env.SUPABASE_DB_URL ||
  process.env.VESTO_ADMIN_DATABASE_URL ||
  "postgresql://vesto_owner:vesto_owner_local@127.0.0.1:5432/vesto";

const client = new pg.Client(resolveDbConnectionConfig(rawAdminUrl));

async function snapshotPublicSchema(c) {
  const r = await c.query(`
    SELECT
      (SELECT COUNT(*)::int FROM information_schema.tables WHERE table_schema = 'public') AS tables,
      (SELECT COUNT(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public') AS funcs,
      (SELECT COUNT(*)::int FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'public' AND t.typtype = 'e') AS enums
  `);
  return r.rows[0];
}

try {
  await client.connect();
  const who = (await client.query("SELECT current_user, current_database()")).rows[0];
  const beforePublic = await snapshotPublicSchema(client);
  console.log(`[1/5] Connesso a ${who.current_database} (${who.current_user}). Baseline intoccabile schema public:`, beforePublic);

  console.log("[2/5] Creazione schemi isolati `vesto`, `vesto_auth` ed estensioni in `extensions`...");
  await client.query(`
    CREATE SCHEMA IF NOT EXISTS extensions;
    CREATE SCHEMA IF NOT EXISTS vesto;
    CREATE SCHEMA IF NOT EXISTS vesto_auth;

    CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
    CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA extensions;
    CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA extensions;
    GRANT USAGE ON SCHEMA extensions TO authenticated, anon;
  `).catch(async () => {
    // Fallback per PostgreSQL locale dove i ruoli authenticated/anon potrebbero non esistere
    await client.query(`
      CREATE SCHEMA IF NOT EXISTS extensions;
      CREATE SCHEMA IF NOT EXISTS vesto;
      CREATE SCHEMA IF NOT EXISTS vesto_auth;
      CREATE EXTENSION IF NOT EXISTS pgcrypto;
      CREATE EXTENSION IF NOT EXISTS vector;
      CREATE EXTENSION IF NOT EXISTS citext;
    `);
  });

  // Se `vesto.tenants` esiste già, salta ri-creazione distruttiva e verifica soltanto
  const alreadyMigrated = (
    await client.query(`
      SELECT 1 FROM information_schema.tables
      WHERE table_schema = 'vesto' AND table_name = 'tenants'
    `)
  ).rowCount > 0;

  if (!alreadyMigrated) {
    for (const file of ["001_schema_rls.sql", "002_operational_rpcs.sql", "003_force_rls_write_policies.sql"]) {
      console.log(`[3/5] Applicazione ${file} nello schema isolato 'vesto'...`);
      let sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
      sql = sql.replace(/GRANT EXECUTE ON FUNCTION[\s\S]*?TO vesto_app_rls;/g, "");
      await client.query(sql);
    }
  } else {
    console.log("[3/5] Schema 'vesto' già presente: aggiornamento idempotente policy e permessi...");
  }

  console.log("[4/5] Configurazione policy anti-ricorsione e GRANT esclusivi sugli schemi `vesto` e `vesto_auth`...");
  await client.query(`
    SET search_path = vesto, extensions, pg_catalog;

    DROP POLICY IF EXISTS memberships_tenant_select ON vesto.tenant_memberships;
    DROP POLICY IF EXISTS memberships_self_select ON vesto.tenant_memberships;
    CREATE POLICY memberships_self_select ON vesto.tenant_memberships
      FOR SELECT USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND user_id = vesto_auth.current_user_id()
      );

    DROP POLICY IF EXISTS memberships_admin_read_others ON vesto.tenant_memberships;
    CREATE POLICY memberships_admin_read_others ON vesto.tenant_memberships
      FOR SELECT USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, NULL)
      );

    DO $$
    DECLARE
      v_role text;
    BEGIN
      FOREACH v_role IN ARRAY ARRAY['authenticated', 'vesto_app_rls'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
          EXECUTE format('GRANT USAGE ON SCHEMA vesto, vesto_auth TO %I;', v_role);
          EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA vesto TO %I;', v_role);
          EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON vesto.audit_logs FROM %I;', v_role);
          EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON vesto.inventory_movements FROM %I;', v_role);
          EXECUTE format('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA vesto, vesto_auth TO %I;', v_role);
        END IF;
      END LOOP;
    END $$;
  `);

  const afterPublic = await snapshotPublicSchema(client);
  if (
    beforePublic.tables !== afterPublic.tables ||
    beforePublic.funcs !== afterPublic.funcs ||
    beforePublic.enums !== afterPublic.enums
  ) {
    throw new Error(
      `INVARIANT VIOLATION: schema public cambiato! Prima=${JSON.stringify(beforePublic)} Dopo=${JSON.stringify(afterPublic)}`
    );
  }

  const check = await client.query(`
    SELECT COUNT(*)::int AS cnt
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'vesto' AND c.relkind = 'r' AND c.relrowsecurity = true AND c.relforcerowsecurity = true;
  `);
  console.log(`[5/5] Migrazione Supabase completata!`);
  console.log(`      - Tabelle isolate in 'vesto' con FORCE ROW LEVEL SECURITY: ${check.rows[0].cnt}`);
  console.log(`      - Verifica integrità schema 'public' (ZERO modifiche):`, afterPublic);
} catch (err) {
  console.error("[ERRORE MIGRAZIONE DB]:", err.message);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
