#!/usr/bin/env node
/**
 * Cross-platform SQL invariant runner (Windows PowerShell/CMD, macOS, Linux)
 * Esegue `packages/db/tests/verify_rls_and_invariants.sql` tramite il driver Node `pg`
 * sotto il ruolo `vesto_app_rls` (`NOBYPASSRLS`) senza dipendere dal binario CLI `psql`
 * né dalla sintassi env Unix `PGPASSWORD=...`.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const SQL_TEST_FILE = path.join(REPO_ROOT, "packages/db/tests/verify_rls_and_invariants.sql");

const connectionString =
  process.env.VESTO_RLS_DATABASE_URL ||
  "postgresql://vesto_app_rls:vesto_app_rls_local@127.0.0.1:5432/vesto";

const client = new pg.Client({ connectionString });
client.on("notice", (msg) => {
  console.log(`[PG NOTICE] ${msg.message}`);
});

try {
  await client.connect();
  const sql = fs.readFileSync(SQL_TEST_FILE, "utf8");
  await client.query(sql);
  console.log("[OK] Suite invarianti SQL FORCE RLS completata con successo.");
} catch (err) {
  console.error("[FAIL] Violazione invariante SQL/RLS:", err.message);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
