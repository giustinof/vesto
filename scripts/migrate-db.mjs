#!/usr/bin/env node
/**
 * Vesto — Supabase Cloud & Local PostgreSQL Migration Bootstrapper (Windows, macOS, Linux)
 *
 * Compatibile al 100% sia con Supabase Cloud (`postgres.[project-ref]` pooler/direct TLS)
 * sia con PostgreSQL 16+ standalone:
 *  1. Attiva `pgcrypto`, `vector` (`pgvector`), `citext`
 *  2. Applica `001_schema_rls.sql`, `002_operational_rpcs.sql`, `003_force_rls_write_policies.sql`
 *  3. Configura i permessi `FORCE ROW LEVEL SECURITY` sia per il ruolo nativo Supabase `authenticated`
 *     (così PostgREST / `@supabase/supabase-js` funziona subito con la `anon` key + JWT utente, ZERO `service_role`!)
 *     sia per `vesto_app_rls` in locale, mantenendo `has_tenant_role` owned dal proprietario schema (`postgres`)
 *     senza richiedere privilegi `SUPERUSER` non concessi su Supabase Cloud.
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

try {
  await client.connect();
  const who = (await client.query("SELECT current_user, current_database()")).rows[0];
  console.log(`[1/4] Connesso a ${who.current_database} come ${who.current_user}. Verifica estensioni...`);

  await client.query(`
    CREATE EXTENSION IF NOT EXISTS pgcrypto;
    CREATE EXTENSION IF NOT EXISTS vector;
    CREATE EXTENSION IF NOT EXISTS citext;
  `);

  // Crea `vesto_app_rls` se non siamo su Supabase (dove `authenticated` esiste già) o se il ruolo ha CREATEROLE
  await client.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vesto_app_rls') THEN
        BEGIN
          CREATE ROLE vesto_app_rls WITH LOGIN PASSWORD 'vesto_app_rls_local' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
        EXCEPTION WHEN insufficient_privilege THEN
          RAISE NOTICE 'Ruolo vesto_app_rls saltato (ambiente cloud gestito: uso ruolo nativo authenticated)';
        END;
      END IF;
    END $$;
  `);

  for (const file of ["001_schema_rls.sql", "002_operational_rpcs.sql", "003_force_rls_write_policies.sql"]) {
    console.log(`[2/4] Applicazione ${file}...`);
    let sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
    // Rendi i GRANT a vesto_app_rls tolleranti caso mai su cloud esista solo `authenticated`
    if (file === "002_operational_rpcs.sql") {
      sql = sql.replace(/GRANT EXECUTE ON FUNCTION[\s\S]*?TO vesto_app_rls;/g, "");
    }
    await client.query(sql);
  }

  console.log("[3/4] Configurazione policy anti-ricorsione e GRANT per ruolo Supabase `authenticated` / `vesto_app_rls`...");
  await client.query(`
    DROP POLICY IF EXISTS memberships_tenant_select ON public.tenant_memberships;
    DROP POLICY IF EXISTS memberships_self_select ON public.tenant_memberships;
    CREATE POLICY memberships_self_select ON public.tenant_memberships
      FOR SELECT USING (
        tenant_id = app_auth.current_tenant_id()
        AND user_id = app_auth.current_user_id()
      );

    -- Su Supabase `postgres` possiede `supabase_admin` / `BYPASSRLS` per le funzioni SECURITY DEFINER;
    -- in locale se esiste `vesto_auth_definer` lo assegniamo.
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vesto_auth_definer') THEN
        GRANT USAGE ON SCHEMA public, app_auth TO vesto_auth_definer;
        GRANT SELECT ON public.tenant_memberships, public.remote_support_sessions, public.profiles, public.devices, public.licenses TO vesto_auth_definer;
        ALTER FUNCTION app_auth.has_tenant_role(uuid, public.app_role[]) OWNER TO vesto_auth_definer;
        ALTER FUNCTION app_auth.has_location_access(uuid, uuid, public.app_role[]) OWNER TO vesto_auth_definer;
        ALTER FUNCTION app_auth.has_active_support_session(uuid) OWNER TO vesto_auth_definer;
        ALTER FUNCTION app_auth.is_calling_device_healthy(uuid) OWNER TO vesto_auth_definer;
      END IF;
    END $$;

    DROP POLICY IF EXISTS memberships_admin_read_others ON public.tenant_memberships;
    CREATE POLICY memberships_admin_read_others ON public.tenant_memberships
      FOR SELECT USING (
        tenant_id = app_auth.current_tenant_id()
        AND app_auth.has_tenant_role(tenant_id, NULL)
      );

    DO $$
    DECLARE
      v_role text;
    BEGIN
      FOREACH v_role IN ARRAY ARRAY['authenticated', 'anon', 'vesto_app_rls'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = v_role) THEN
          EXECUTE format('GRANT USAGE ON SCHEMA public, app_auth TO %I;', v_role);
          IF v_role <> 'anon' THEN
            EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO %I;', v_role);
            EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON public.audit_logs FROM %I;', v_role);
            EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE ON public.inventory_movements FROM %I;', v_role);
            EXECUTE format('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public, app_auth TO %I;', v_role);
          END IF;
        END IF;
      END LOOP;
    END $$;
  `);

  const check = await client.query(`
    SELECT COUNT(*)::int AS cnt
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relrowsecurity = true AND c.relforcerowsecurity = true;
  `);
  console.log(`[4/4] Migrazione completata su ${who.current_database}: ${check.rows[0].cnt} tabelle protette da FORCE ROW LEVEL SECURITY.`);
} catch (err) {
  console.error("[ERRORE MIGRAZIONE DB]:", err.message);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
