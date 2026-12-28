#!/usr/bin/env node
/**
 * Cross-platform SQL invariant runner (Supabase Cloud & Local PostgreSQL)
 * Esegue `packages/db/tests/verify_rls_and_invariants.sql` forzando nella transazione
 * il ruolo `NOBYPASSRLS` (`authenticated` su Supabase Cloud o `vesto_app_rls` in locale).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { resolveDbConnectionConfig } from "../packages/db/index.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const SQL_TEST_FILE = path.join(REPO_ROOT, "packages/db/tests/verify_rls_and_invariants.sql");

const client = new pg.Client(resolveDbConnectionConfig());
client.on("notice", (msg) => {
  console.log(`[PG NOTICE] ${msg.message}`);
});

try {
  await client.connect();
  const roleRes = await client.query(`
    SELECT rolname FROM pg_roles
    WHERE rolname IN ('authenticated', 'vesto_app_rls') AND rolbypassrls = false
    ORDER BY CASE WHEN rolname = 'authenticated' THEN 0 ELSE 1 END
    LIMIT 1
  `);
  const targetRole = roleRes.rows[0]?.rolname;

  let sql = fs.readFileSync(SQL_TEST_FILE, "utf8");
  if (targetRole) {
    sql = sql.replace("BEGIN;", `BEGIN;\nSET LOCAL ROLE ${pg.escapeIdentifier(targetRole)};`);
  }
  await client.query(sql);
  console.log(`[OK] Suite invarianti SQL FORCE RLS completata con successo (ruolo verificato: ${targetRole || "current_user"}).`);
} catch (err) {
  console.error("[FAIL] Violazione invariante SQL/RLS:", err.message);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
