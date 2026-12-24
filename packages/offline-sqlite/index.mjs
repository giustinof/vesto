/**
 * @vesto/offline-sqlite — Cache Locale SQLite & Coda Outbox Idempotente per Vesto Cassa e Vesto Gestione
 *
 * Utilizza il motore SQLite nativo (`node:sqlite` / compatibile schema Rust `rusqlite` in Tauri v2) per:
 * 1. Custodire lo snapshot locale del catalogo varianti + EAN-13 + alias fornitore per scansioni < 5 ms anche senza rete
 * 2. Verificare il lease firmato Ed25519 e l'high-water mark temporale anti-rollback (`clock_tampered`)
 * 3. Accodare vendite/resi/scambi non fiscali in `pos_outbox` con `client_tx_uuid` idempotente
 * 4. Riconciliare automaticamente la coda verso PostgreSQL/Supabase al ritorno online senza perdere mai operazioni
 */

import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";
import { verifyLeaseOffline } from "../domains/licensing/index.mjs";

export class VestoOfflineSqliteStore {
  constructor(dbFilePath = ":memory:") {
    this.dbFilePath = dbFilePath;
    this.db = new DatabaseSync(dbFilePath);
    this.#initSchema();
  }

  #initSchema() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS device_lease_cache (
        device_id TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        signature_base64 TEXT NOT NULL,
        verify_pubkey_pem TEXT NOT NULL,
        high_water_mark_utc TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS catalog_variants_cache (
        variant_id TEXT PRIMARY KEY,
        product_id TEXT NOT NULL,
        brand_name TEXT NOT NULL,
        season_code TEXT NOT NULL,
        model_code TEXT NOT NULL,
        product_name TEXT NOT NULL,
        variant_code TEXT NOT NULL,
        color_label TEXT,
        size_code TEXT NOT NULL,
        internal_ean13 TEXT NOT NULL UNIQUE,
        retail_price_cents INTEGER NOT NULL,
        local_on_hand_qty INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS barcode_aliases_cache (
        barcode_value TEXT PRIMARY KEY,
        variant_id TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pos_outbox (
        client_tx_uuid TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        location_id TEXT NOT NULL,
        register_id TEXT NOT NULL,
        cassa_device_id TEXT NOT NULL,
        tx_type TEXT NOT NULL,
        payment_method_tag TEXT NOT NULL,
        lines_json TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        sync_status TEXT NOT NULL DEFAULT 'pending',
        synced_tx_number TEXT,
        last_error TEXT
      );
    `);
  }

  saveSignedLease(deviceId, signedLease) {
    const nowIso = new Date().toISOString();
    const existing = this.db
      .prepare("SELECT high_water_mark_utc FROM device_lease_cache WHERE device_id = ?")
      .get(deviceId);

    const prevHwm = existing ? Date.parse(existing.high_water_mark_utc) : 0;
    const leaseTime = Date.parse(signedLease.payload.last_seen_server_time);
    const hwmIso = new Date(Math.max(prevHwm, leaseTime)).toISOString();

    this.db
      .prepare(`
        INSERT INTO device_lease_cache (device_id, payload_json, signature_base64, verify_pubkey_pem, high_water_mark_utc, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(device_id) DO UPDATE SET
          payload_json = excluded.payload_json,
          signature_base64 = excluded.signature_base64,
          verify_pubkey_pem = excluded.verify_pubkey_pem,
          high_water_mark_utc = excluded.high_water_mark_utc,
          updated_at = excluded.updated_at
      `)
      .run(
        deviceId,
        JSON.stringify(signedLease.payload),
        signedLease.signatureBase64,
        signedLease.verifyPublicKeyPem,
        hwmIso,
        nowIso
      );
  }

  assertOperationalLease(deviceId, localClockUtc = new Date()) {
    const row = this.db
      .prepare("SELECT * FROM device_lease_cache WHERE device_id = ?")
      .get(deviceId);

    if (!row) {
      return { valid: false, status: "unlicensed", reason: "Nessun lease Ed25519 presente nella cache locale SQLite" };
    }

    const check = verifyLeaseOffline({
      payload: JSON.parse(row.payload_json),
      signatureBase64: row.signature_base64,
      verifyPublicKeyPem: row.verify_pubkey_pem,
      localClockUtc,
      highWaterMarkUtc: row.high_water_mark_utc,
    });

    if (check.newHighWaterMarkUtc) {
      this.db
        .prepare("UPDATE device_lease_cache SET high_water_mark_utc = ? WHERE device_id = ?")
        .run(check.newHighWaterMarkUtc, deviceId);
    }
    return check;
  }

  syncVariantsSnapshot(variantsList) {
    const upsertVar = this.db.prepare(`
      INSERT INTO catalog_variants_cache (
        variant_id, product_id, brand_name, season_code, model_code, product_name,
        variant_code, color_label, size_code, internal_ean13, retail_price_cents, local_on_hand_qty, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(variant_id) DO UPDATE SET
        retail_price_cents = excluded.retail_price_cents,
        local_on_hand_qty = excluded.local_on_hand_qty,
        updated_at = excluded.updated_at
    `);
    const upsertAlias = this.db.prepare(`
      INSERT INTO barcode_aliases_cache (barcode_value, variant_id)
      VALUES (?, ?)
      ON CONFLICT(barcode_value) DO UPDATE SET variant_id = excluded.variant_id
    `);

    const nowIso = new Date().toISOString();
    for (const v of variantsList) {
      upsertVar.run(
        v.variant_id,
        v.product_id,
        v.brand_name,
        v.season_code,
        v.model_code,
        v.product_name,
        v.variant_code,
        v.color_label || "",
        v.size_code,
        v.internal_ean13,
        Number(v.retail_price_cents || 0),
        Number(v.local_on_hand_qty || 0),
        nowIso
      );
      for (const alias of v.aliases || []) {
        upsertAlias.run(alias, v.variant_id);
      }
    }
  }

  lookupBarcodeOffline(barcode) {
    const clean = String(barcode || "").trim();
    let row = this.db
      .prepare("SELECT * FROM catalog_variants_cache WHERE internal_ean13 = ?")
      .get(clean);
    if (row) return { ...row, matched_via: "sqlite_internal_ean13" };

    const alias = this.db
      .prepare("SELECT variant_id FROM barcode_aliases_cache WHERE barcode_value = ?")
      .get(clean);
    if (!alias) return null;

    row = this.db
      .prepare("SELECT * FROM catalog_variants_cache WHERE variant_id = ?")
      .get(alias.variant_id);
    return row ? { ...row, matched_via: "sqlite_supplier_alias" } : null;
  }

  enqueueOfflinePosTransaction({
    tenantId,
    locationId,
    registerId,
    cassaDeviceId,
    txType = "sale",
    paymentMethodTag = "card",
    lines,
    localClockUtc = new Date(),
  }) {
    const leaseCheck = this.assertOperationalLease(cassaDeviceId, localClockUtc);
    if (!leaseCheck.valid) {
      throw new Error(`LEASE_BLOCKED [${leaseCheck.status}]: ${leaseCheck.reason}`);
    }

    const clientTxUuid = crypto.randomUUID();
    this.db
      .prepare(`
        INSERT INTO pos_outbox (
          client_tx_uuid, tenant_id, location_id, register_id, cassa_device_id,
          tx_type, payment_method_tag, lines_json, occurred_at, sync_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
      `)
      .run(
        clientTxUuid,
        tenantId,
        locationId,
        registerId,
        cassaDeviceId,
        txType,
        paymentMethodTag,
        JSON.stringify(lines),
        localClockUtc.toISOString()
      );

    // Aggiorna ottimisticamente lo stock locale in SQLite
    const updateLocalQty = this.db.prepare(
      "UPDATE catalog_variants_cache SET local_on_hand_qty = local_on_hand_qty + ? WHERE variant_id = ?"
    );
    for (const line of lines) {
      updateLocalQty.run(Number(line.direction) * Number(line.qty), line.variant_id);
    }

    return { clientTxUuid, leaseStatus: leaseCheck };
  }

  listPendingOutbox() {
    return this.db
      .prepare("SELECT * FROM pos_outbox WHERE sync_status = 'pending' ORDER BY occurred_at ASC")
      .all()
      .map((r) => ({ ...r, lines: JSON.parse(r.lines_json) }));
  }

  markOutboxSynced(clientTxUuid, txNumber) {
    this.db
      .prepare("UPDATE pos_outbox SET sync_status = 'synced', synced_tx_number = ?, last_error = NULL WHERE client_tx_uuid = ?")
      .run(txNumber, clientTxUuid);
  }

  getOutboxDiagnostics() {
    const pending = this.db
      .prepare("SELECT COUNT(*) AS cnt, MIN(occurred_at) AS oldest FROM pos_outbox WHERE sync_status = 'pending'")
      .get();
    const synced = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM pos_outbox WHERE sync_status = 'synced'")
      .get();
    const cachedVariants = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM catalog_variants_cache")
      .get();
    return {
      pendingOutboxCount: Number(pending.cnt || 0),
      oldestPendingAt: pending.oldest || null,
      syncedOutboxCount: Number(synced.cnt || 0),
      cachedVariantsCount: Number(cachedVariants.cnt || 0),
    };
  }
}
