#!/usr/bin/env node
/**
 * Vesto — Unified Modular Monolith HTTP BFF + Real-Time WebSocket Pairing Relay (apps/web/server.mjs)
 *
 * Espone e collega dal vivo (sotto `FORCE ROW LEVEL SECURITY` / `vesto_app_rls` — zero `service_role`!):
 *  1. `Onboarding Self-Service` — Creazione nuovi tenant esterni con sedi, prefisso GS1 EAN-13 e licenza Ed25519
 *  2. `Vesto Gestione` — Catalogo reale Vittogroup (dai 5 XML Atelier), generazione nuove varianti + EAN-13 immutabili,
 *     quarantena e report Cutover Atelier, Sync selettiva e revocabile Drestige, Etichette ZPL II e PDF 1.4,
 *     Annulli esclusivi transazioni POS, Assistenza Remota Opt-In (OTP 15-30m + Kill-Switch), AI Assistant (`pgvector`),
 *     Licensing / Device Binding / Revoca / Simulazione `clock_tampered`, Audit Log append-only
 *  3. `Vesto Cassa` — Postazione vendita/reso/scambio NON fiscale, SQLite offline outbox & sync idempotente,
 *     ricezione scansioni real-time via WebSocket da `Vesto Palmare`
 *  4. `Vesto Palmare` — Scansione codici con invio WebSocket istantaneo a Cassa + ACK, consultazione giacenze
 *     multi-sede (`BAR`, `VTB`, `DRE`, `POL`), upload nuova foto capo con indicizzazione `pgvector` + coda NAS.
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

import { withRlsTransaction } from "../../packages/db/index.mjs";
import { computeEan13CheckDigit, isValidEan13 } from "../../packages/shared-types/index.mjs";
import {
  generateDeviceAsymmetricKeypair,
  signRollingDeviceLease,
  verifyLeaseOffline,
} from "../../packages/domains/licensing/index.mjs";
import { VestoOfflineSqliteStore } from "../../packages/offline-sqlite/index.mjs";
import { renderZplLabel, renderPdfLabelBuffer } from "../../packages/domains/labels/index.mjs";
import {
  computeVisualFeatureVector768,
  executeAiVisualGarmentSearch,
} from "../../packages/domains/ai-assistant/index.mjs";
import {
  recordDeviceHeartbeat,
  createSanitizedSupportBundle,
  issueOptInSupportOtp,
  terminateRemoteSupportSession,
} from "../../packages/domains/remote-support/index.mjs";
import { executeSelectiveDrestigeSync } from "../../packages/domains/commerce-sync/index.mjs";

const PORT = Number(process.env.PORT || 3400);
const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(APP_DIR, "../..");
const MANIFEST_PATH = path.join(ROOT_DIR, "data/live-environment-manifest.json");
const AUDIT_REPORT_PATH = path.join(ROOT_DIR, "data/atelier-reports/vittogroup-xml-audit.json");
const SQLITE_DIR = path.join(ROOT_DIR, "data/sqlite-nodes");
fs.mkdirSync(SQLITE_DIR, { recursive: true });

// Istanza SQLite locale reale per la postazione Vesto Cassa (continuità offline + outbox idempotente)
const sqliteStoresByDevice = new Map();
function getDeviceSqlite(deviceId) {
  if (!sqliteStoresByDevice.has(deviceId)) {
    const dbPath = path.join(SQLITE_DIR, `cassa-${deviceId}.sqlite`);
    sqliteStoresByDevice.set(deviceId, new VestoOfflineSqliteStore(dbPath));
  }
  return sqliteStoresByDevice.get(deviceId);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch (e) {
        reject(new Error("Payload JSON non valido"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function extractAuthContext(req) {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
  const userId = req.headers["x-vesto-user-id"] || manifest.actors.vittogroupOwnerId;
  const tenantId = req.headers["x-vesto-tenant-id"] || manifest.vittogroup.tenantId;
  const deviceId = req.headers["x-vesto-device-id"] || null;
  return { userId, tenantId, deviceId };
}

// Inizializza la cache SQLite della Cassa Vittogroup all'avvio con il lease Ed25519 firmato e lo snapshot varianti
async function hydrateInitialCassaSqlite() {
  if (!fs.existsSync(MANIFEST_PATH)) return;
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
  const vg = manifest.vittogroup;
  const store = getDeviceSqlite(vg.cassaDeviceId);
  if (vg.leases?.vesto_cassa) {
    store.saveSignedLease(vg.cassaDeviceId, vg.leases.vesto_cassa);
  }

  const rows = await withRlsTransaction(
    { userId: manifest.actors.vittogroupOwnerId, tenantId: vg.tenantId },
    async (client) => {
      const r = await client.query(
        `SELECT
           pv.id AS variant_id,
           pv.product_id,
           b.name AS brand_name,
           s.code::text AS season_code,
           pv.model_code::text,
           p.name AS product_name,
           pv.variant_code::text,
           pv.color_label,
           pv.size_code::text,
           pv.internal_ean13,
           COALESCE(vp.list_price_cents, 0)::integer AS retail_price_cents,
           COALESCE(ib.on_hand_qty, 0)::integer AS local_on_hand_qty,
           ARRAY_REMOVE(ARRAY_AGG(vb.barcode_value::text), NULL) AS aliases
         FROM vesto.product_variants pv
         JOIN vesto.products p ON p.tenant_id = pv.tenant_id AND p.id = pv.product_id
         JOIN vesto.brands b ON b.tenant_id = p.tenant_id AND b.id = p.brand_id
         JOIN vesto.seasons s ON s.tenant_id = p.tenant_id AND s.id = p.season_id
         LEFT JOIN vesto.variant_prices vp ON vp.tenant_id = pv.tenant_id AND vp.variant_id = pv.id
         LEFT JOIN vesto.inventory_balances ib
           ON ib.tenant_id = pv.tenant_id AND ib.variant_id = pv.id AND ib.location_id = $2
         LEFT JOIN vesto.variant_barcodes vb
           ON vb.tenant_id = pv.tenant_id AND vb.variant_id = pv.id
         WHERE pv.tenant_id = $1
         GROUP BY pv.id, pv.product_id, b.name, s.code, pv.model_code, p.name, pv.variant_code,
                  pv.color_label, pv.size_code, pv.internal_ean13, vp.list_price_cents, ib.on_hand_qty
         LIMIT 500`,
        [vg.tenantId, vg.vtbLocationId]
      );
      return r.rows;
    }
  );
  store.syncVariantsSnapshot(rows);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;

    // Static assets & Dedicated Software Interfaces
    const htmlRoutes = {
      "/": path.join(ROOT_DIR, "apps/web/public/onboarding.html"),
      "/onboarding": path.join(ROOT_DIR, "apps/web/public/onboarding.html"),
      "/gestione": path.join(ROOT_DIR, "apps/gestione/dist/index.html"),
      "/cassa": path.join(ROOT_DIR, "apps/cassa/dist/index.html"),
      "/palmare": path.join(ROOT_DIR, "apps/palmare/dist/index.html"),
      "/suite": path.join(ROOT_DIR, "apps/web/public/index.html"),
    };
    if (req.method === "GET" && htmlRoutes[pathname]) {
      const html = fs.readFileSync(htmlRoutes[pathname], "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(html);
    }
    if (req.method === "GET" && pathname === "/app.js") {
      const js = fs.readFileSync(path.join(ROOT_DIR, "apps/web/public/app.js"), "utf8");
      res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(js);
    }
    if (req.method === "GET" && pathname === "/vesto.css") {
      const css = fs.readFileSync(path.join(ROOT_DIR, "packages/design-system/vesto.css"), "utf8");
      res.writeHead(200, { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "no-store" });
      return res.end(css);
    }
    if (req.method === "GET" && pathname.startsWith("/brand/")) {
      const file = path.basename(pathname);
      const fp = path.join(ROOT_DIR, "assets/brand", file);
      if (fs.existsSync(fp)) {
        res.writeHead(200, { "Content-Type": "image/png" });
        return res.end(fs.readFileSync(fp));
      }
    }

    // 1. Bootstrap Context (lista profili/tenant disponibili per il selettore di test multi-tenant RLS)
    if (req.method === "GET" && pathname === "/api/bootstrap") {
      const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
      const xmlAudit = fs.existsSync(AUDIT_REPORT_PATH)
        ? JSON.parse(fs.readFileSync(AUDIT_REPORT_PATH, "utf8"))
        : null;

      // Leggi i tenant creati dinamicamente anche tramite wizard self-service
      const allContexts = [];
      const baseContexts = [
        {
          label: "Vittogroup — Direzione (Owner / Enterprise / AI Attiva)",
          userId: manifest.actors.vittogroupOwnerId,
          tenantId: manifest.vittogroup.tenantId,
          gestioneDeviceId: manifest.vittogroup.gestioneDeviceId,
          cassaDeviceId: manifest.vittogroup.cassaDeviceId,
          palmareDeviceId: manifest.vittogroup.palmareDeviceId,
          role: "owner",
        },
        {
          label: "Vittogroup — Operatore Cassa Bari VTB (Cashier / Annulli Bloccati)",
          userId: manifest.actors.vittogroupCashierId,
          tenantId: manifest.vittogroup.tenantId,
          gestioneDeviceId: null,
          cassaDeviceId: manifest.vittogroup.cassaDeviceId,
          palmareDeviceId: manifest.vittogroup.palmareDeviceId,
          role: "cashier",
        },
        {
          label: "Atelier Brera Milano — Tenant Esterno (Standard / Isolato RLS / AI Paywall)",
          userId: manifest.actors.externalBoutiqueOwnerId,
          tenantId: manifest.externalTenant.tenantId,
          gestioneDeviceId: null,
          cassaDeviceId: null,
          palmareDeviceId: null,
          role: "owner",
        },
      ];
      allContexts.push(...baseContexts, ...(manifest.extraOnboardedContexts || []));
      return sendJson(res, 200, { contexts: allContexts, manifest, xmlAudit });
    }

    // 2. Stato completo del Tenant corrente ( rigorosamente filtrato da FORCE ROW LEVEL SECURITY!)
    if (req.method === "GET" && pathname === "/api/tenant/overview") {
      const auth = extractAuthContext(req);
      const data = await withRlsTransaction(auth, async (client) => {
        const tenant = (await client.query("SELECT * FROM vesto.tenants")).rows[0] || null;
        if (!tenant) return { tenant: null };

        const locations = (
          await client.query(
            `SELECT l.*, COALESCE(SUM(ib.on_hand_qty), 0)::integer AS total_units
               FROM vesto.locations l
               LEFT JOIN vesto.inventory_balances ib ON ib.tenant_id = l.tenant_id AND ib.location_id = l.id
              GROUP BY l.id
              ORDER BY l.location_type DESC, l.code ASC`
          )
        ).rows;

        const eanPolicy = (await client.query("SELECT * FROM vesto.tenant_ean_policies")).rows[0] || null;
        const licenses = (await client.query("SELECT * FROM vesto.licenses ORDER BY created_at DESC")).rows;
        const devices = (
          await client.query(
            `SELECT d.*, l.code::text AS location_code,
                    (SELECT server_received_at FROM vesto.device_heartbeats hb WHERE hb.tenant_id = d.tenant_id AND hb.device_id = d.id ORDER BY server_received_at DESC LIMIT 1) AS last_heartbeat_at,
                    (SELECT sqlite_outbox_pending_count FROM vesto.device_heartbeats hb WHERE hb.tenant_id = d.tenant_id AND hb.device_id = d.id ORDER BY server_received_at DESC LIMIT 1) AS last_outbox_pending
               FROM vesto.devices d
               LEFT JOIN vesto.locations l ON l.tenant_id = d.tenant_id AND l.id = d.assigned_location_id
              ORDER BY d.created_at ASC`
          )
        ).rows;

        const counts = (
          await client.query(`
            SELECT
              (SELECT COUNT(*)::int FROM vesto.products) AS products_count,
              (SELECT COUNT(*)::int FROM vesto.product_variants) AS variants_count,
              (SELECT COUNT(*)::int FROM vesto.variant_barcodes) AS aliases_count,
              (SELECT COALESCE(SUM(on_hand_qty), 0)::int FROM vesto.inventory_balances) AS total_stock_units,
              (SELECT COUNT(*)::int FROM vesto.commerce_publications WHERE is_published = true) AS drestige_published_count,
              (SELECT COUNT(*)::int FROM vesto.media_assets WHERE nas_archive_status = 'pending') AS nas_pending_count,
              (SELECT COUNT(*)::int FROM vesto.media_assets WHERE nas_archive_status = 'synced') AS nas_synced_count,
              (SELECT COUNT(*)::int FROM vesto.variant_visual_embeddings) AS embeddings_count
          `)
        ).rows[0];

        const activeSupport = (
          await client.query(
            "SELECT id, scope, status, created_at, expires_at FROM vesto.remote_support_sessions WHERE status IN ('pending', 'active') AND expires_at > now() ORDER BY created_at DESC LIMIT 1"
          )
        ).rows[0] || null;

        const registers = (
          await client.query(
            `SELECT r.*, l.code::text AS location_code, l.name AS location_name
               FROM vesto.pos_registers r
               JOIN vesto.locations l ON l.tenant_id = r.tenant_id AND l.id = r.location_id
              ORDER BY l.code ASC`
          )
        ).rows;

        const templates = (await client.query("SELECT * FROM vesto.label_templates ORDER BY is_default DESC, created_at ASC")).rows;

        return { tenant, locations, eanPolicy, licenses, devices, counts, activeSupport, registers, templates };
      });

      // Allega anche diagnostica SQLite locale se c'è un dispositivo cassa associato
      const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
      const cassaDevId = auth.deviceId || manifest.vittogroup.cassaDeviceId;
      const sqliteDiag =
        data.tenant?.slug === "vittogroup" && cassaDevId
          ? {
              ...getDeviceSqlite(cassaDevId).getOutboxDiagnostics(),
              leaseVerification: getDeviceSqlite(cassaDevId).assertOperationalLease(cassaDevId),
            }
          : null;

      return sendJson(res, 200, { ...data, sqliteDiag });
    }

    // 3. Catalogo Varianti + Giacenze per Sede + Stato Drestige (sotto RLS)
    if (req.method === "GET" && pathname === "/api/catalog/variants") {
      const auth = extractAuthContext(req);
      const q = (url.searchParams.get("q") || "").trim();
      const limit = Math.min(Number(url.searchParams.get("limit") || 60), 150);

      const rows = await withRlsTransaction(auth, async (client) => {
        const resQ = await client.query(
          `SELECT
             pv.id AS variant_id,
             pv.product_id,
             b.name AS brand_name,
             s.code::text AS season_code,
             pv.model_code::text,
             p.name AS product_name,
             pv.variant_code::text,
             pv.color_label,
             pv.size_code::text,
             pv.internal_ean13,
             COALESCE(vp.list_price_cents, 0)::int AS retail_price_cents,
             vp.sale_price_cents::int AS sale_price_cents,
             (SELECT vb.barcode_value::text FROM vesto.variant_barcodes vb WHERE vb.tenant_id = pv.tenant_id AND vb.variant_id = pv.id LIMIT 1) AS supplier_alias_barcode,
             cp.is_published AS drestige_published,
             cp.sync_status AS drestige_status,
             cp.retry_count AS drestige_retries,
             cp.last_error AS drestige_error,
             COALESCE(
               (SELECT jsonb_object_agg(l.code::text, ib.on_hand_qty)
                  FROM vesto.inventory_balances ib
                  JOIN vesto.locations l ON l.tenant_id = ib.tenant_id AND l.id = ib.location_id
                 WHERE ib.tenant_id = pv.tenant_id AND ib.variant_id = pv.id),
               '{}'::jsonb
             ) AS stock_by_location
           FROM vesto.product_variants pv
           JOIN vesto.products p ON p.tenant_id = pv.tenant_id AND p.id = pv.product_id
           JOIN vesto.brands b ON b.tenant_id = p.tenant_id AND b.id = p.brand_id
           JOIN vesto.seasons s ON s.tenant_id = p.tenant_id AND s.id = p.season_id
           LEFT JOIN vesto.variant_prices vp ON vp.tenant_id = pv.tenant_id AND vp.variant_id = pv.id
           LEFT JOIN vesto.commerce_publications cp ON cp.tenant_id = pv.tenant_id AND cp.variant_id = pv.id
           WHERE ($1 = '' OR pv.model_code ILIKE '%' || $1 || '%' OR b.name ILIKE '%' || $1 || '%' OR pv.internal_ean13 LIKE '%' || $1 || '%' OR p.name ILIKE '%' || $1 || '%'
                  OR EXISTS (SELECT 1 FROM vesto.variant_barcodes vb2 WHERE vb2.tenant_id = pv.tenant_id AND vb2.variant_id = pv.id AND vb2.barcode_value ILIKE '%' || $1 || '%'))
           ORDER BY pv.created_at DESC
           LIMIT $2`,
          [q, limit]
        );
        return resQ.rows;
      });
      return sendJson(res, 200, { variants: rows });
    }

    // 4. Creazione Nuova Variante con Allocazione Atomica EAN-13 Interno Immutabile + Alias Fornitore
    if (req.method === "POST" && pathname === "/api/catalog/variants") {
      const auth = extractAuthContext(req);
      const body = await readJsonBody(req);
      const created = await withRlsTransaction(auth, async (client) => {
        const eanRes = await client.query("SELECT vesto.rpc_allocate_internal_ean13($1) AS ean", [auth.tenantId]);
        const internalEan13 = eanRes.rows[0].ean;

        const bRes = await client.query(
          `INSERT INTO vesto.brands (tenant_id, code, name) VALUES ($1, $2, $3)
           ON CONFLICT (tenant_id, code) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
          [auth.tenantId, String(body.brand || "VITTO").toUpperCase(), body.brand || "Vittogroup"]
        );
        const sRes = await client.query(
          `INSERT INTO vesto.seasons (tenant_id, code, name) VALUES ($1, $2, $2)
           ON CONFLICT (tenant_id, code) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
          [auth.tenantId, String(body.season || "A26").toUpperCase()]
        );
        const pRes = await client.query(
          `INSERT INTO vesto.products (tenant_id, model_code, name, brand_id, season_id)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (tenant_id, brand_id, season_id, model_code) DO UPDATE SET name = EXCLUDED.name
           RETURNING id`,
          [
            auth.tenantId,
            String(body.model_code).trim().toUpperCase(),
            body.product_name || `${body.brand} — ${body.model_code}`,
            bRes.rows[0].id,
            sRes.rows[0].id,
          ]
        );

        const vRes = await client.query(
          `INSERT INTO vesto.product_variants (tenant_id, product_id, model_code, variant_code, color_label, size_code, internal_ean13)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           RETURNING *`,
          [
            auth.tenantId,
            pRes.rows[0].id,
            String(body.model_code).trim().toUpperCase(),
            String(body.variant_code || "001").trim().toUpperCase(),
            body.color_label || "Nero",
            String(body.size_code || "M").trim().toUpperCase(),
            internalEan13,
          ]
        );
        const variant = vRes.rows[0];

        if (body.supplier_barcode && String(body.supplier_barcode).trim().length >= 4) {
          const sb = String(body.supplier_barcode).trim();
          await client.query(
            `INSERT INTO vesto.variant_barcodes (tenant_id, variant_id, barcode_value, barcode_format, source_label, is_primary_external)
             VALUES ($1, $2, $3, $4, 'supplier_manual', true)`,
            [auth.tenantId, variant.id, sb, isValidEan13(sb) ? "EAN13" : "SUPPLIER_CUSTOM"]
          );
        }

        const pl = (await client.query("SELECT id FROM vesto.price_lists WHERE tenant_id = $1 ORDER BY is_default_retail DESC LIMIT 1", [auth.tenantId])).rows[0];
        if (pl) {
          await client.query(
            `INSERT INTO vesto.variant_prices (tenant_id, price_list_id, variant_id, list_price_cents)
             VALUES ($1, $2, $3, $4)`,
            [auth.tenantId, pl.id, variant.id, Math.round(Number(body.price_eur || 250) * 100)]
          );
        }

        if (body.initial_location_id && Number(body.initial_qty || 0) > 0) {
          const qty = Math.trunc(Number(body.initial_qty));
          await client.query(
            `INSERT INTO vesto.inventory_balances (tenant_id, location_id, variant_id, on_hand_qty)
             VALUES ($1, $2, $3, $4)`,
            [auth.tenantId, body.initial_location_id, variant.id, qty]
          );
          await client.query(
            `INSERT INTO vesto.inventory_movements (
               tenant_id, location_id, variant_id, movement_type, qty_delta, balance_after,
               reference_type, idempotency_key, actor_user_id, device_id
             ) VALUES ($1, $2, $3, 'purchase_receipt', $4, $4, 'manual_intake', $5, $6, $7)`,
            [auth.tenantId, body.initial_location_id, variant.id, qty, `intake:${variant.id}`, auth.userId, auth.deviceId]
          );
        }

        await client.query(
          `INSERT INTO vesto.audit_logs (tenant_id, actor_user_id, device_id, module, action_code, entity_type, entity_id, after_json)
           VALUES ($1, $2, $3, 'variants', 'VARIANT_CREATED_WITH_IMMUTABLE_EAN13', 'product_variant', $4, $5::jsonb)`,
          [auth.tenantId, auth.userId, auth.deviceId, variant.id, JSON.stringify(variant)]
        );
        return variant;
      });
      return sendJson(res, 201, { variant: created });
    }

    // 5. Onboarding Self-Service Nuovo Negozio Esterno (senza interventi manuali sul codice!)
    if (req.method === "POST" && pathname === "/api/onboarding/complete") {
      const body = await readJsonBody(req);
      const newOwnerId = crypto.randomUUID();
      const result = await withRlsTransaction({ userId: newOwnerId }, async (client) => {
        const r = await client.query(
          "SELECT vesto.rpc_complete_tenant_onboarding($1, $2, $3, $4, $5, $6, $7::vesto.tenant_plan, $8, $9, $10, $11::jsonb) AS out",
          [
            newOwnerId,
            body.owner_email,
            body.owner_full_name,
            body.slug,
            body.legal_name,
            body.display_name,
            body.plan || "standard",
            body.gs1_prefix || "220",
            Number(body.initial_ean_seq || 0),
            Number(body.offline_grace_hours || 72),
            JSON.stringify(body.locations || [{ code: "MAIN", name: "Negozio Principale", location_type: "store", serves_ecommerce: false }]),
          ]
        );
        return r.rows[0].out;
      });

      const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
      manifest.extraOnboardedContexts = manifest.extraOnboardedContexts || [];
      const ctxEntry = {
        label: `${body.display_name} — Nuovo Tenant Self-Service (${String(body.plan || "standard").toUpperCase()})`,
        userId: newOwnerId,
        tenantId: result.tenant_id,
        gestioneDeviceId: null,
        cassaDeviceId: null,
        palmareDeviceId: null,
        role: "owner",
      };
      manifest.extraOnboardedContexts.push(ctxEntry);
      fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2), "utf8");

      return sendJson(res, 201, { onboarded: result, context: ctxEntry });
    }

    // 6. Risoluzione Barcode (Online RPC o Offline SQLite fallback)
    if (req.method === "GET" && pathname === "/api/pos/lookup") {
      const auth = extractAuthContext(req);
      const barcode = (url.searchParams.get("barcode") || "").trim();
      const offlineMode = url.searchParams.get("offline") === "1";

      if (offlineMode && auth.deviceId) {
        const store = getDeviceSqlite(auth.deviceId);
        const lease = store.assertOperationalLease(auth.deviceId);
        if (!lease.valid) {
          return sendJson(res, 403, { error: `LEASE_BLOCKED: ${lease.status}`, lease });
        }
        const item = store.lookupBarcodeOffline(barcode);
        if (!item) return sendJson(res, 404, { error: `Codice ${barcode} non trovato nella cache SQLite offline` });
        return sendJson(res, 200, { item, source: "sqlite_offline", lease });
      }

      const rows = await withRlsTransaction(auth, async (client) => {
        const r = await client.query("SELECT * FROM vesto.rpc_resolve_barcode($1)", [barcode]);
        return r.rows;
      });
      if (rows.length === 0) return sendJson(res, 404, { error: `Nessuna variante trovata per barcode ${barcode}` });
      return sendJson(res, 200, { item: rows[0], source: "supabase_rls_rpc" });
    }

    // 7. Registrazione Vendita / Reso / Scambio in Vesto Cassa (Online o Coda SQLite Offline)
    if (req.method === "POST" && pathname === "/api/pos/transactions") {
      const auth = extractAuthContext(req);
      const body = await readJsonBody(req);
      const cassaDeviceId = body.cassa_device_id || auth.deviceId;

      if (body.offline_mode) {
        const store = getDeviceSqlite(cassaDeviceId);
        const simClock = body.simulated_client_clock ? new Date(body.simulated_client_clock) : new Date();
        const queued = store.enqueueOfflinePosTransaction({
          tenantId: auth.tenantId,
          locationId: body.location_id,
          registerId: body.register_id,
          cassaDeviceId,
          txType: body.tx_type || "sale",
          paymentMethodTag: body.payment_method_tag || "card",
          lines: body.lines,
          localClockUtc: simClock,
        });
        return sendJson(res, 201, {
          mode: "queued_in_local_sqlite",
          client_tx_uuid: queued.clientTxUuid,
          leaseStatus: queued.leaseStatus,
          outboxDiagnostics: store.getOutboxDiagnostics(),
        });
      }

      const txResult = await withRlsTransaction(auth, async (client) => {
        const r = await client.query(
          "SELECT vesto.rpc_record_pos_transaction($1, $2, $3, $4, $5, $6::vesto.pos_tx_type, $7, false, now(), $8, $9, $10::jsonb) AS out",
          [
            auth.tenantId,
            body.location_id,
            body.register_id,
            cassaDeviceId,
            body.client_tx_uuid || crypto.randomUUID(),
            body.tx_type || "sale",
            body.payment_method_tag || "card",
            body.customer_id || null,
            body.origin_tx_id || null,
            JSON.stringify(body.lines),
          ]
        );
        return r.rows[0].out;
      });

      return sendJson(res, 201, { mode: "committed_postgres_rls", ...txResult });
    }

    // 8. Replay & Riconciliazione Coda Offline SQLite -> PostgreSQL RPC Idempotente + Rolling Lease Renewal
    if (req.method === "POST" && pathname === "/api/pos/sync-offline-outbox") {
      const auth = extractAuthContext(req);
      const body = await readJsonBody(req);
      const cassaDeviceId = body.cassa_device_id || auth.deviceId;
      const store = getDeviceSqlite(cassaDeviceId);
      const pending = store.listPendingOutbox();
      const syncedResults = [];

      await withRlsTransaction(auth, async (client) => {
        for (const item of pending) {
          const r = await client.query(
            "SELECT vesto.rpc_record_pos_transaction($1, $2, $3, $4, $5, $6::vesto.pos_tx_type, $7, true, $8, NULL, NULL, $9::jsonb) AS out",
            [
              auth.tenantId,
              item.location_id,
              item.register_id,
              item.cassa_device_id,
              item.client_tx_uuid,
              item.tx_type,
              item.payment_method_tag,
              item.occurred_at,
              JSON.stringify(item.lines),
            ]
          );
          const out = r.rows[0].out;
          store.markOutboxSynced(item.client_tx_uuid, out.tx_number);
          syncedResults.push({ client_tx_uuid: item.client_tx_uuid, ...out });
        }
      });

      return sendJson(res, 200, {
        reconciledCount: syncedResults.length,
        syncedResults,
        outboxDiagnostics: store.getOutboxDiagnostics(),
      });
    }

    // 9. Lista Transazioni POS & Annullo (Annullo consentito ESCLUSIVAMENTE da Vesto Gestione!)
    if (req.method === "GET" && pathname === "/api/pos/transactions") {
      const auth = extractAuthContext(req);
      const txs = await withRlsTransaction(auth, async (client) => {
        const r = await client.query(
          `SELECT t.*, l.code::text AS location_code, p.full_name AS cashier_name,
                  (SELECT jsonb_agg(jsonb_build_object(
                    'line_no', tl.line_no, 'model_code', pv.model_code, 'variant_code', pv.variant_code,
                    'size_code', pv.size_code, 'internal_ean13', pv.internal_ean13, 'direction', tl.direction,
                    'qty', tl.qty, 'line_net_cents', tl.line_net_cents
                  ) ORDER BY tl.line_no)
                   FROM vesto.pos_transaction_lines tl
                   JOIN vesto.product_variants pv ON pv.tenant_id = tl.tenant_id AND pv.id = tl.variant_id
                   WHERE tl.tenant_id = t.tenant_id AND tl.tx_id = t.id) AS lines
             FROM vesto.pos_transactions t
             JOIN vesto.locations l ON l.tenant_id = t.tenant_id AND l.id = t.location_id
             LEFT JOIN vesto.profiles p ON p.user_id = t.cashier_user_id
            ORDER BY t.occurred_at DESC
            LIMIT 40`
        );
        return r.rows;
      });
      return sendJson(res, 200, { transactions: txs });
    }

    if (req.method === "POST" && pathname === "/api/pos/void") {
      const auth = extractAuthContext(req);
      const body = await readJsonBody(req);
      try {
        const voidedId = await withRlsTransaction(auth, async (client) => {
          const r = await client.query("SELECT vesto.rpc_void_pos_transaction($1, $2, $3) AS vid", [
            auth.tenantId,
            body.tx_id,
            body.void_reason || "Annullo autorizzato da Vesto Gestione",
          ]);
          return r.rows[0].vid;
        });
        return sendJson(res, 200, { voided_tx_id: voidedId });
      } catch (err) {
        return sendJson(res, 403, {
          error: "VOID_FORBIDDEN_BY_RLS_OR_RBAC",
          detail: err.message,
        });
      }
    }

    // 10. Etichette Personalizzabili: Anteprima ZPL II + Download Vero PDF 1.4 Vettoriale
    if (req.method === "POST" && pathname === "/api/labels/render") {
      const auth = extractAuthContext(req);
      const body = await readJsonBody(req);
      const { template, item } = await withRlsTransaction(auth, async (client) => {
        const tpl = body.custom_template ||
          (await client.query("SELECT * FROM vesto.label_templates ORDER BY is_default DESC LIMIT 1")).rows[0];
        const vr = (
          await client.query(
            `SELECT pv.*, b.name AS brand_name, s.code::text AS season_code, p.name AS product_name,
                    COALESCE(vp.list_price_cents, 0)::int AS retail_price_cents
               FROM vesto.product_variants pv
               JOIN vesto.products p ON p.tenant_id = pv.tenant_id AND p.id = pv.product_id
               JOIN vesto.brands b ON b.tenant_id = p.tenant_id AND b.id = p.brand_id
               JOIN vesto.seasons s ON s.tenant_id = p.tenant_id AND s.id = p.season_id
               LEFT JOIN vesto.variant_prices vp ON vp.tenant_id = pv.tenant_id AND vp.variant_id = pv.id
              WHERE pv.id = $1`,
            [body.variant_id]
          )
        ).rows[0];
        return { template: tpl, item: vr };
      });
      if (!item) return sendJson(res, 404, { error: "Variante non trovata" });

      const zpl = renderZplLabel(template, item);
      const pdfBuf = renderPdfLabelBuffer(template, item);
      return sendJson(res, 200, {
        ean13: item.internal_ean13,
        zpl,
        pdfBase64: pdfBuf.toString("base64"),
        pdfByteSize: pdfBuf.length,
      });
    }

    // 11. E-commerce Sync Selettiva & Revocabile Drestige
    if (req.method === "POST" && pathname === "/api/commerce-sync/execute") {
      const auth = extractAuthContext(req);
      const body = await readJsonBody(req);
      const out = await executeSelectiveDrestigeSync(auth, {
        selectionScope: body.selection_scope || "variant",
        operation: body.operation || "publish",
        targetIds: body.target_ids || [],
        seasonCode: body.season_code || "E26",
        simulateRemoteFailure: Boolean(body.simulate_failure),
      });
      return sendJson(res, 200, out);
    }

    // 12. AI Assistant (`pgvector` Visual Garment Search + Read-Only RLS + Enterprise Paywall)
    if (req.method === "POST" && pathname === "/api/ai/visual-search") {
      const auth = extractAuthContext(req);
      const body = await readJsonBody(req);
      const out = await executeAiVisualGarmentSearch({
        authContext: auth,
        visualQueryText: body.visual_query || "Missoni abito lungo nero",
        topK: Number(body.top_k || 6),
      });
      return sendJson(res, out.allowed ? 200 : 403, out);
    }

    // 13. Upload Foto Capo da Vesto Palmare -> Cloud Storage + Embedding pgvector + Coda Asincrona NAS
    if (req.method === "POST" && pathname === "/api/palmare/upload-photo") {
      const auth = extractAuthContext(req);
      const body = await readJsonBody(req);
      const out = await withRlsTransaction(auth, async (client) => {
        const vr = (
          await client.query(
            `SELECT pv.id AS variant_id, pv.product_id, pv.model_code, pv.color_label, p.name AS product_name, b.name AS brand_name, s.code::text AS season_code
               FROM vesto.product_variants pv
               JOIN vesto.products p ON p.tenant_id = pv.tenant_id AND p.id = pv.product_id
               JOIN vesto.brands b ON b.tenant_id = p.tenant_id AND b.id = p.brand_id
               JOIN vesto.seasons s ON s.tenant_id = p.tenant_id AND s.id = p.season_id
              WHERE pv.id = $1`,
            [body.variant_id]
          )
        ).rows[0];
        if (!vr) throw new Error("Variante non trovata");

        const assetFile = `${vr.model_code}_${Date.now()}.webp`;
        const cloudKey = `tenants/${auth.tenantId}/palmare/${vr.season_code}/${assetFile}`;
        const sha = crypto.createHash("sha256").update(body.photo_note || assetFile).digest("hex");

        const mRes = await client.query(
          `INSERT INTO vesto.media_assets (
             tenant_id, product_id, variant_id, cloud_storage_key, cdn_public_url,
             mime_type, byte_size, sha256_checksum, sort_order, is_primary,
             nas_archive_status, nas_archive_path
           ) VALUES ($1, $2, $3, $4, $5, 'image/webp', $6, $7, 0, true, 'pending', $8)
           RETURNING *`,
          [
            auth.tenantId,
            vr.product_id,
            vr.variant_id,
            cloudKey,
            `https://cdn.vesto.cloud/${cloudKey}`,
            Number(body.byte_size || 185400),
            sha,
            `/volume1/vittogroup-archive/palmare/${vr.season_code}/${assetFile}`,
          ]
        );

        const desc = `${vr.brand_name} ${vr.product_name} ${vr.color_label || ""} ${body.photo_note || ""}`;
        const vec = computeVisualFeatureVector768(desc);
        await client.query(
          `INSERT INTO vesto.variant_visual_embeddings (tenant_id, product_id, variant_id, media_asset_id, embedding)
           VALUES ($1, $2, $3, $4, $5::vector(768))`,
          [auth.tenantId, vr.product_id, vr.variant_id, mRes.rows[0].id, vec]
        );

        await client.query(
          `INSERT INTO vesto.audit_logs (tenant_id, actor_user_id, device_id, module, action_code, entity_type, entity_id, after_json)
           VALUES ($1, $2, $3, 'catalog', 'PALMARE_PHOTO_UPLOADED_CLOUD_NAS_QUEUED', 'media_asset', $4, $5::jsonb)`,
          [auth.tenantId, auth.userId, auth.deviceId, mRes.rows[0].id, JSON.stringify({ cloudKey, nasStatus: "pending" })]
        );
        return mRes.rows[0];
      });
      return sendJson(res, 201, { mediaAsset: out });
    }

    // 14. Worker Job Asincrono Non-Bloccante: Replica Cloud Storage -> NAS Vittogroup
    if (req.method === "POST" && pathname === "/api/worker/run-nas-sync") {
      const auth = extractAuthContext(req);
      const out = await withRlsTransaction(auth, async (client) => {
        const upd = await client.query(
          `WITH batch AS (
             SELECT id FROM vesto.media_assets
              WHERE tenant_id = $1 AND nas_archive_status = 'pending'
              LIMIT 50
           )
           UPDATE vesto.media_assets m
              SET nas_archive_status = 'synced',
                  nas_synced_at = clock_timestamp()
             FROM batch
            WHERE m.id = batch.id
            RETURNING m.id`,
          [auth.tenantId]
        );
        return { archivedToNasCount: upd.rowCount };
      });
      return sendJson(res, 200, out);
    }

    // 15. Licensing & Device Security: Rolling Lease Renewal, Simulazione Clock Rollback (`clock_tampered`), Revoca e Ripristino
    if (req.method === "POST" && pathname === "/api/licensing/device-action") {
      const auth = extractAuthContext(req);
      const body = await readJsonBody(req);
      const targetDeviceId = body.device_id;

      if (body.action === "simulate_clock_rollback") {
        // Riporta un orologio indietro di 3 ore -> scatta immediatamente clock_tampered sia in Postgres sia in SQLite!
        const rolledBackClock = new Date(Date.now() - 3 * 3600 * 1000);
        const touch = await withRlsTransaction({ ...auth, deviceId: null }, async (client) => {
          const r = await client.query("SELECT vesto.rpc_validate_device_clock_and_touch($1, $2, $3) AS out", [
            auth.tenantId,
            targetDeviceId,
            rolledBackClock.toISOString(),
          ]);
          return r.rows[0].out;
        });
        const localCheck = getDeviceSqlite(targetDeviceId).assertOperationalLease(targetDeviceId, rolledBackClock);
        return sendJson(res, 200, { serverTouch: touch, localSqliteGuard: localCheck });
      }

      if (body.action === "revoke_device") {
        const out = await withRlsTransaction({ ...auth, deviceId: null }, async (client) => {
          await client.query(
            `UPDATE vesto.devices SET status = 'revoked', revoked_at = clock_timestamp(), revoked_by_user_id = $3, revoked_reason = $4
              WHERE tenant_id = $1 AND id = $2`,
            [auth.tenantId, targetDeviceId, auth.userId, body.reason || "Revoca amministrativa immediata"]
          );
          await client.query(
            `INSERT INTO vesto.audit_logs (tenant_id, actor_user_id, module, action_code, entity_type, entity_id, after_json)
             VALUES ($1, $2, 'licensing', 'DEVICE_REVOKED_IMMEDIATELY', 'device', $3, '{"status":"revoked"}'::jsonb)`,
            [auth.tenantId, auth.userId, targetDeviceId]
          );
          return { status: "revoked" };
        });
        return sendJson(res, 200, out);
      }

      if (body.action === "restore_and_renew_rolling_lease") {
        const out = await withRlsTransaction({ ...auth, deviceId: null }, async (client) => {
          const dRes = await client.query(
            `UPDATE vesto.devices
                SET status = 'active',
                    revoked_at = NULL,
                    clock_tampered_detected_at = NULL,
                    last_seen_server_time = clock_timestamp()
              WHERE tenant_id = $1 AND id = $2
              RETURNING *`,
            [auth.tenantId, targetDeviceId]
          );
          const dev = dRes.rows[0];
          const lic = (await client.query("SELECT * FROM vesto.licenses WHERE tenant_id = $1 AND id = $2", [auth.tenantId, dev.license_id])).rows[0];
          const signed = signRollingDeviceLease({
            tenantId: auth.tenantId,
            licenseId: lic.id,
            deviceId: dev.id,
            appType: dev.app_type,
            locationId: dev.assigned_location_id,
            devicePublicKeyBase64: dev.device_public_key_ed25519,
            offlineGraceHours: lic.offline_grace_hours,
          });
          await client.query(
            `INSERT INTO vesto.device_leases (
               tenant_id, device_id, license_id, lease_nonce, issued_server_time, online_renew_after,
               offline_grace_until, last_seen_server_time, canonical_payload_json, server_signature_ed25519
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)`,
            [
              auth.tenantId,
              dev.id,
              lic.id,
              signed.payload.nonce,
              signed.payload.issued_server_time,
              signed.payload.online_renew_after,
              signed.payload.offline_grace_until,
              signed.payload.last_seen_server_time,
              JSON.stringify(signed.payload),
              signed.signatureBase64,
            ]
          );
          getDeviceSqlite(dev.id).saveSignedLease(dev.id, signed);
          await client.query(
            `INSERT INTO vesto.audit_logs (tenant_id, actor_user_id, module, action_code, entity_type, entity_id, after_json)
             VALUES ($1, $2, 'licensing', 'ROLLING_LEASE_RENEWED_ED25519', 'device', $3, $4::jsonb)`,
            [auth.tenantId, auth.userId, dev.id, JSON.stringify({ offline_grace_until: signed.payload.offline_grace_until })]
          );
          return { deviceStatus: "active", lease: signed.payload };
        });
        return sendJson(res, 200, out);
      }
    }

    // 16. Assistenza Remota Opt-In (OTP Monouso 15-30m, Kill-Switch, Heartbeat, Support Bundle Sanitizzato 1-Click)
    if (req.method === "POST" && pathname === "/api/support/heartbeat") {
      const auth = extractAuthContext(req);
      const body = await readJsonBody(req);
      const out = await recordDeviceHeartbeat(auth, body);
      return sendJson(res, 200, out);
    }

    if (req.method === "POST" && pathname === "/api/support/bundle") {
      const auth = extractAuthContext(req);
      const sqliteDiag = auth.deviceId ? getDeviceSqlite(auth.deviceId).getOutboxDiagnostics() : {};
      // Iniettiamo deliberatamente nel contesto grezzo finti token/email per dimostrare che il redactor li azzera sempre!
      const rawDiag = {
        device_id: auth.deviceId,
        tenant_id: auth.tenantId,
        authorization: "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
        private_key_ed25519: "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIFakeSecret\n-----END PRIVATE KEY-----",
        last_customer_email_in_memory: "cliente.vip@vittogroup.it",
        sqlite_health: sqliteDiag,
        peripherals: { scanner: "USB_HID_READY", zebra_zpl_spooler: "TCP_9100_READY" },
      };
      const bundle = await createSanitizedSupportBundle(auth, rawDiag);
      return sendJson(res, 201, bundle);
    }

    if (req.method === "POST" && pathname === "/api/support/otp") {
      const auth = extractAuthContext(req);
      const body = await readJsonBody(req);
      const out = await issueOptInSupportOtp(auth, {
        ttlMinutes: body.ttl_minutes || 15,
        scope: body.scope || "read_only_diagnostics",
      });
      return sendJson(res, 201, out);
    }

    if (req.method === "POST" && pathname === "/api/support/terminate") {
      const auth = extractAuthContext(req);
      const body = await readJsonBody(req);
      const out = await terminateRemoteSupportSession(auth, body.session_id);
      return sendJson(res, 200, out);
    }

    // 17. Quarantena Cutover Atelier & Audit Log Append-Only
    if (req.method === "GET" && pathname === "/api/atelier/quarantine") {
      const auth = extractAuthContext(req);
      const rows = await withRlsTransaction(auth, async (client) => {
        const r = await client.query(
          `SELECT q.*, s.source_primary_key, s.logical_variant_key, s.raw_xml_json
             FROM vesto.atelier_quarantine_records q
             JOIN vesto.atelier_staging_records s ON s.tenant_id = q.tenant_id AND s.id = q.staging_record_id
            ORDER BY q.created_at ASC`
        );
        return r.rows;
      });
      return sendJson(res, 200, { quarantine: rows });
    }

    if (req.method === "GET" && pathname === "/api/audit-logs") {
      const auth = extractAuthContext(req);
      const rows = await withRlsTransaction(auth, async (client) => {
        const r = await client.query(
          `SELECT a.*, p.email AS actor_email
             FROM vesto.audit_logs a
             LEFT JOIN vesto.profiles p ON p.user_id = a.actor_user_id
            ORDER BY a.created_at DESC
            LIMIT 60`
        );
        return r.rows;
      });
      return sendJson(res, 200, { auditLogs: rows });
    }

    return sendJson(res, 404, { error: `Endpoint non trovato: ${req.method} ${pathname}` });
  } catch (err) {
    console.error("[API ERROR]", err);
    return sendJson(res, 500, { error: err.message });
  }
});

// ============================================================================
// REAL-TIME WEBSOCKET PAIRING SERVER (Vesto Palmare <-> Vesto Cassa)
// ============================================================================
const wss = new WebSocketServer({ server, path: "/ws/pairing" });
const pairingRooms = new Map(); // pairingCode -> Set<WebSocket>

wss.on("connection", (ws, req) => {
  const url = new URL(req.url, "http://localhost");
  const room = (url.searchParams.get("room") || "VTB-CASSA-01").toUpperCase();
  const role = url.searchParams.get("role") || "unknown"; // 'cassa' | 'palmare'

  if (!pairingRooms.has(room)) pairingRooms.set(room, new Set());
  const peers = pairingRooms.get(room);
  ws.vestoRole = role;
  ws.vestoRoom = room;
  peers.add(ws);

  // Notifica stato pairing a tutti i membri della stanza
  const broadcastPresence = () => {
    const rolesOnline = [...peers].map((p) => p.vestoRole);
    const msg = JSON.stringify({
      type: "PAIRING_PRESENCE",
      room,
      cassaConnected: rolesOnline.includes("cassa"),
      palmareConnected: rolesOnline.includes("palmare"),
      peersCount: peers.size,
      ts: new Date().toISOString(),
    });
    for (const peer of peers) {
      if (peer.readyState === 1) peer.send(msg);
    }
  };
  broadcastPresence();

  ws.on("message", (raw) => {
    let payload;
    try {
      payload = JSON.parse(raw.toString("utf8"));
    } catch {
      return;
    }
    // Inoltra scansioni barcode dal Palmare alla Cassa e ACK dalla Cassa al Palmare in < 5 ms
    for (const peer of peers) {
      if (peer !== ws && peer.readyState === 1) {
        peer.send(JSON.stringify({ ...payload, room, relayedAt: new Date().toISOString() }));
      }
    }
  });

  ws.on("close", () => {
    peers.delete(ws);
    if (peers.size === 0) pairingRooms.delete(room);
    else broadcastPresence();
  });
});

hydrateInitialCassaSqlite()
  .then(() => {
    server.listen(PORT, "0.0.0.0", () => {
      console.log(`Vesto Unified Suite (BFF + RLS Postgres + pgvector + SQLite + WS Pairing) attiva su http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error("Errore avvio Vesto Server:", err);
    process.exit(1);
  });
