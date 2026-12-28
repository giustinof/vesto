#!/usr/bin/env node
/**
 * Vesto — Cross-Platform Database Schema & FORCE RLS Bootstrapper (Windows, macOS, Linux)
 *
 * Applica in ordine:
 *  1. Estensioni (`pgcrypto`, `vector` / `pgvector`, `citext`) e ruolo applicativo `vesto_app_rls` (`NOBYPASSRLS`)
 *  2. `packages/db/migrations/001_schema_rls.sql` (39 tabelle + `FORCE ROW LEVEL SECURITY`)
 *  3. `packages/db/migrations/002_operational_rpcs.sql` (RPC atomiche Onboarding, Barcode Lookup, POS)
 *  4. `packages/db/migrations/003_force_rls_write_policies.sql` + helper role non-ricorsivo `vesto_auth_definer`
 *
 * Uso:
 *   VESTO_ADMIN_DATABASE_URL="postgresql://postgres:password@127.0.0.1:5432/vesto" pnpm db:migrate
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const MIGRATIONS_DIR = path.join(REPO_ROOT, "packages/db/migrations");

const adminUrl =
  process.env.VESTO_ADMIN_DATABASE_URL ||
  "postgresql://postgres:postgres@127.0.0.1:5432/vesto";

const client = new pg.Client({ connectionString: adminUrl });

try {
  await client.connect();
  console.log("[1/4] Verifica estensioni PostgreSQL + pgvector e ruoli RLS...");
  await client.query(`
    CREATE EXTENSION IF NOT EXISTS pgcrypto;
    CREATE EXTENSION IF NOT EXISTS vector;
    CREATE EXTENSION IF NOT EXISTS citext;
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vesto_app_rls') THEN
        CREATE ROLE vesto_app_rls WITH LOGIN PASSWORD 'vesto_app_rls_local' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vesto_auth_definer') THEN
        CREATE ROLE vesto_auth_definer NOLOGIN BYPASSRLS;
      END IF;
    END $$;
  `);

  for (const file of ["001_schema_rls.sql", "002_operational_rpcs.sql", "003_force_rls_write_policies.sql"]) {
    console.log(`[2/4] Applicazione ${file}...`);
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
    await client.query(sql);
  }

  console.log("[3/4] Configurazione permessi NOBYPASSRLS e anti-ricorsione RLS...");
  await client.query(`
    DROP POLICY IF EXISTS memberships_tenant_select ON public.tenant_memberships;
    DROP POLICY IF EXISTS memberships_self_select ON public.tenant_memberships;
    CREATE POLICY memberships_self_select ON public.tenant_memberships
      FOR SELECT USING (
        tenant_id = app_auth.current_tenant_id()
        AND user_id = app_auth.current_user_id()
      );

    GRANT USAGE ON SCHEMA public, app_auth TO vesto_auth_definer;
    GRANT SELECT ON public.tenant_memberships, public.remote_support_sessions, public.profiles, public.devices, public.licenses TO vesto_auth_definer;
    ALTER FUNCTION app_auth.has_tenant_role(uuid, public.app_role[]) OWNER TO vesto_auth_definer;
    ALTER FUNCTION app_auth.has_location_access(uuid, public.app_role[]) OWNER TO vesto_auth_definer;
    ALTER FUNCTION app_auth.has_active_support_session(uuid) OWNER TO vesto_auth_definer;
    ALTER FUNCTION app_auth.is_calling_device_healthy(uuid) OWNER TO vesto_auth_definer;

    DROP POLICY IF EXISTS memberships_admin_read_others ON public.tenant_memberships;
    CREATE POLICY memberships_admin_read_others ON public.tenant_memberships
      FOR SELECT USING (
        tenant_id = app_auth.current_tenant_id()
        AND app_auth.has_tenant_role(tenant_id, NULL)
      );

    GRANT USAGE ON SCHEMA public, app_auth TO vesto_app_rls;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO vesto_app_rls;
    REVOKE UPDATE, DELETE, TRUNCATE ON public.audit_logs FROM vesto_app_rls;
    REVOKE UPDATE, DELETE, TRUNCATE ON public.inventory_movements FROM vesto_app_rls;
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public, app_auth TO vesto_app_rls;
  `);

  const check = await client.query(`
    SELECT COUNT(*)::int AS cnt
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity = true AND c.relforcerowsecurity = true;
  `);
  console.log(`[4/4] Migrazione completata: ${check.rows[0].cnt} tabelle protette da FORCE ROW LEVEL SECURITY.`);
} catch (err) {
  console.error("[ERRORE MIGRAZIONE DB]:", err.message);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
