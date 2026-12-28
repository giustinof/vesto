#!/usr/bin/env node
/**
 * Vesto — Seed & Cutover Bootstrapper (Eseguito interamente sotto NOBYPASSRLS / FORCE RLS!)
 *
 * Prepara l'ambiente live testabile con:
 * 1. Tenant 1: `vittogroup` (Piano Enterprise -> AI Assistant attivo di default, sync NAS asincrona abilitata,
 *    prefisso GS1 EAN-13 interno `240` verificato libero da collisioni, 4 sedi reali dai file XML:
 *    - `BAR` (Magazzino Centrale Baricentro - warehouse, serves_ecommerce=true)
 *    - `VTB` (Boutique Vittogroup Bari - store, serves_ecommerce=true)
 *    - `DRE` (Boutique / Hub Drestige - store, serves_ecommerce=true)
 *    - `POL` (Boutique Vittogroup Polignano - store, serves_ecommerce=true)
 *    + Dispositivi registrati con chiavi asimmetriche Ed25519 e lease firmato a finestra mobile 72h
 *    + Esecuzione del Cutover Reale dai 5 XML Atelier (catalogo, varianti, EAN-13 `240...`, alias originali,
 *      giacenze 4 sedi, quarantena collisioni reali, embedding visivi `pgvector`, clienti).
 * 2. Tenant 2: `atelier-brera-milano` (Piano Standard -> creato tramite Onboarding Self-Service,
 *    AI Assistant bloccato dietro paywall Enterprise, prefisso EAN `215`) per testare isolamento RLS e paywall.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withRlsTransaction, rlsPool } from "../packages/db/index.mjs";
import {
  generateDeviceAsymmetricKeypair,
  signRollingDeviceLease,
} from "../packages/domains/licensing/index.mjs";
import { recordDeviceHeartbeat } from "../packages/domains/remote-support/index.mjs";
import { executeSelectiveDrestigeSync } from "../packages/domains/commerce-sync/index.mjs";
import { runOneShotAtelierCutover } from "../packages/domains/one-shot-atelier-import/index.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");
const SEED_MANIFEST_PATH = path.join(REPO_ROOT, "data/live-environment-manifest.json");

export const DEMO_ACTORS = {
  vittogroupOwnerId: "a1000000-0000-4000-8000-000000000001",
  vittogroupCashierId: "a1000000-0000-4000-8000-000000000002",
  externalBoutiqueOwnerId: "b2000000-0000-4000-8000-000000000001",
};

async function main() {
  console.log("[1/5] Provisioning tenant 'vittogroup' (3 negozi + 1 magazzino Baricentro + Drestige)...");

  // Verifica idempotenza se già popolato
  const existingCheck = await withRlsTransaction({ userId: DEMO_ACTORS.vittogroupOwnerId }, async (client) => {
    const m = await client.query(
      "SELECT tenant_id FROM public.tenant_memberships WHERE user_id = $1 LIMIT 1",
      [DEMO_ACTORS.vittogroupOwnerId]
    );
    return m.rowCount > 0 ? m.rows[0].tenant_id : null;
  });

  if (existingCheck && fs.existsSync(SEED_MANIFEST_PATH)) {
    console.log("Ambiente Vittogroup già inizializzato:", SEED_MANIFEST_PATH);
    await rlsPool.end();
    return;
  }

  // 1. Onboarding Vittogroup (Enterprise, prefisso 240 libero, grace period 72h)
  const vgOnboarding = await withRlsTransaction({ userId: DEMO_ACTORS.vittogroupOwnerId }, async (client) => {
    const locations = [
      { code: "BAR", name: "Magazzino Centrale Baricentro", location_type: "warehouse", serves_ecommerce: true },
      { code: "VTB", name: "Boutique Vittogroup Bari", location_type: "store", serves_ecommerce: true },
      { code: "DRE", name: "Boutique Vittogroup Drestige", location_type: "store", serves_ecommerce: true },
      { code: "POL", name: "Boutique Vittogroup Polignano", location_type: "store", serves_ecommerce: true },
    ];
    const res = await client.query(
      "SELECT public.rpc_complete_tenant_onboarding($1, $2, $3, $4, $5, $6, 'enterprise', '240', 1000, 72, $7::jsonb) AS out",
      [
        DEMO_ACTORS.vittogroupOwnerId,
        "direzione@vittogroup.it",
        "Direzione Vittogroup",
        "vittogroup",
        "Vittogroup S.r.l.",
        "Vittogroup & Drestige",
        JSON.stringify(locations),
      ]
    );
    return res.rows[0].out;
  });

  const vgTenantId = vgOnboarding.tenant_id;
  const vgLicenseId = vgOnboarding.license_id;

  // Abilita anche replica asincrona NAS per Vittogroup e registra profilo cassiere
  await withRlsTransaction({ userId: DEMO_ACTORS.vittogroupCashierId }, async (client) => {
    await client.query(
      "INSERT INTO public.profiles (user_id, email, full_name) VALUES ($1, 'cassa.bari@vittogroup.it', 'Operatore Cassa Boutique VTB') ON CONFLICT (user_id) DO NOTHING",
      [DEMO_ACTORS.vittogroupCashierId]
    );
  });

  const vgSetup = await withRlsTransaction(
    { userId: DEMO_ACTORS.vittogroupOwnerId, tenantId: vgTenantId },
    async (client) => {
      await client.query(
        `UPDATE public.tenants
            SET features = features || '{"nas_archival_enabled": true, "ai_assistant_enabled": true, "drestige_sync_enabled": true}'::jsonb
          WHERE id = $1`,
        [vgTenantId]
      );

      const locs = (await client.query("SELECT id, code::text, name, location_type FROM public.locations WHERE tenant_id = $1 ORDER BY location_type DESC, code ASC", [vgTenantId])).rows;
      const vtbLoc = locs.find((l) => l.code === "VTB");
      const barLoc = locs.find((l) => l.code === "BAR");

      await client.query(
        `INSERT INTO public.tenant_memberships (tenant_id, user_id, role, all_locations, allowed_location_ids)
         VALUES ($1, $2, 'cashier', false, ARRAY[$3::uuid])`,
        [vgTenantId, DEMO_ACTORS.vittogroupCashierId, vtbLoc.id]
      );

      const regRes = await client.query(
        "SELECT id, code::text FROM public.pos_registers WHERE tenant_id = $1 AND location_id = $2 LIMIT 1",
        [vgTenantId, vtbLoc.id]
      );
      const vtbRegisterId = regRes.rows[0].id;

      // Enrollment 3 dispositivi (Gestione Desktop, Cassa Desktop, Palmare Mobile) con chiavi Ed25519
      const gestKey = generateDeviceAsymmetricKeypair();
      const cassaKey = generateDeviceAsymmetricKeypair();
      const palmKey = generateDeviceAsymmetricKeypair();

      const dGest = await client.query(
        `INSERT INTO public.devices (tenant_id, license_id, assigned_location_id, device_label, app_type, os_platform, os_version, device_public_key_ed25519, hardware_binding_hash)
         VALUES ($1, $2, $3, 'MacStudio Baricentro — Vesto Gestione', 'vesto_gestione', 'macos', '15.2', $4, 'hw-mac-baricentro-01')
         RETURNING id`,
        [vgTenantId, vgLicenseId, barLoc.id, gestKey.publicKeyBase64]
      );

      const dCassa = await client.query(
        `INSERT INTO public.devices (tenant_id, license_id, assigned_location_id, device_label, app_type, os_platform, os_version, device_public_key_ed25519, hardware_binding_hash)
         VALUES ($1, $2, $3, 'Banco Cassa 01 Bari (VTB) — Vesto Cassa', 'vesto_cassa', 'windows', '11-Pro-24H2', $4, 'hw-win-vtb-cassa01')
         RETURNING id`,
        [vgTenantId, vgLicenseId, vtbLoc.id, cassaKey.publicKeyBase64]
      );

      const dPalm = await client.query(
        `INSERT INTO public.devices (tenant_id, license_id, assigned_location_id, device_label, app_type, os_platform, os_version, device_public_key_ed25519, hardware_binding_hash)
         VALUES ($1, $2, $3, 'iPhone 16 Pro Boutique VTB — Vesto Palmare', 'vesto_palmare', 'ios', '18.2', $4, 'hw-ios-vtb-palm01')
         RETURNING id`,
        [vgTenantId, vgLicenseId, vtbLoc.id, palmKey.publicKeyBase64]
      );

      await client.query("UPDATE public.pos_registers SET bound_device_id = $3 WHERE tenant_id = $1 AND id = $2", [
        vgTenantId,
        vtbRegisterId,
        dCassa.rows[0].id,
      ]);

      const devices = [
        { id: dGest.rows[0].id, appType: "vesto_gestione", locationId: barLoc.id, key: gestKey },
        { id: dCassa.rows[0].id, appType: "vesto_cassa", locationId: vtbLoc.id, key: cassaKey },
        { id: dPalm.rows[0].id, appType: "vesto_palmare", locationId: vtbLoc.id, key: palmKey },
      ];

      const leases = {};
      for (const dev of devices) {
        const signed = signRollingDeviceLease({
          tenantId: vgTenantId,
          licenseId: vgLicenseId,
          deviceId: dev.id,
          appType: dev.appType,
          locationId: dev.locationId,
          devicePublicKeyBase64: dev.key.publicKeyBase64,
          offlineGraceHours: 72,
          features: { ai_assistant_enabled: true, drestige_sync_enabled: true },
        });
        await client.query(
          `INSERT INTO public.device_leases (
             tenant_id, device_id, license_id, lease_nonce, issued_server_time, online_renew_after,
             offline_grace_until, last_seen_server_time, canonical_payload_json, server_signature_ed25519
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)`,
          [
            vgTenantId,
            dev.id,
            vgLicenseId,
            signed.payload.nonce,
            signed.payload.issued_server_time,
            signed.payload.online_renew_after,
            signed.payload.offline_grace_until,
            signed.payload.last_seen_server_time,
            JSON.stringify(signed.payload),
            signed.signatureBase64,
          ]
        );
        leases[dev.appType] = signed;
      }

      return {
        locations: locs,
        vtbLocationId: vtbLoc.id,
        barLocationId: barLoc.id,
        vtbRegisterId,
        gestioneDeviceId: dGest.rows[0].id,
        cassaDeviceId: dCassa.rows[0].id,
        palmareDeviceId: dPalm.rows[0].id,
        leases,
      };
    }
  );

  console.log("[2/5] Invio heartbeat telemetrici iniziali dei 3 dispositivi Vittogroup...");
  for (const [devId, scanner, printer] of [
    [vgSetup.gestioneDeviceId, "connected", "ready"],
    [vgSetup.cassaDeviceId, "paired_mobile", "ready"],
    [vgSetup.palmareDeviceId, "camera_mlkit_ready", "not_configured"],
  ]) {
    await recordDeviceHeartbeat(
      { userId: DEMO_ACTORS.vittogroupOwnerId, tenantId: vgTenantId, deviceId: devId },
      {
        app_version: "0.9.0-rc1",
        build_commit: "00a06a1",
        network_online: true,
        sync_state: "synced",
        sqlite_outbox_pending_count: 0,
        scanner_status: scanner,
        printer_status: printer,
      }
    );
  }

  console.log("[3/5] Esecuzione Cutover Una Tantum dai 5 XML reali di Atelier (data/atelier-raw)...");
  const cutoverResult = await runOneShotAtelierCutover({
    authContext: {
      userId: DEMO_ACTORS.vittogroupOwnerId,
      tenantId: vgTenantId,
      deviceId: vgSetup.gestioneDeviceId,
    },
    xmlDir: path.join(REPO_ROOT, "data/atelier-raw"),
    maxActiveArticlesToCommit: 500,
    maxCustomersToCommit: 350,
  });
  console.log("Cutover completato:", cutoverResult.committedSlice);

  console.log("[4/5] Pubblicazione selettiva iniziale di un lotto collezione E26 su Drestige...");
  const drestigeSync = await executeSelectiveDrestigeSync(
    {
      userId: DEMO_ACTORS.vittogroupOwnerId,
      tenantId: vgTenantId,
      deviceId: vgSetup.gestioneDeviceId,
    },
    { selectionScope: "collection", operation: "publish", seasonCode: "E26" }
  );
  console.log("Sync Drestige:", drestigeSync);

  console.log("[5/5] Onboarding self-service 2° tenant esterno 'atelier-brera-milano' (Piano Standard -> test RLS & paywall AI)...");
  const extOnboarding = await withRlsTransaction({ userId: DEMO_ACTORS.externalBoutiqueOwnerId }, async (client) => {
    const res = await client.query(
      "SELECT public.rpc_complete_tenant_onboarding($1, $2, $3, $4, $5, $6, 'standard', '215', 0, 48, $7::jsonb) AS out",
      [
        DEMO_ACTORS.externalBoutiqueOwnerId,
        "titolare@atelierbrera.it",
        "Chiara Ferri — Atelier Brera",
        "atelier-brera-milano",
        "Atelier Brera Milano S.r.l.",
        "Atelier Brera Milano",
        JSON.stringify([{ code: "BRERA01", name: "Boutique Via Solferino", location_type: "store", serves_ecommerce: false }]),
      ]
    );
    return res.rows[0].out;
  });

  const manifest = {
    seededAt: new Date().toISOString(),
    actors: DEMO_ACTORS,
    vittogroup: {
      tenantId: vgTenantId,
      licenseId: vgLicenseId,
      ...vgSetup,
      cutoverImportRunId: cutoverResult.importRunId,
      cutoverSlice: cutoverResult.committedSlice,
    },
    externalTenant: {
      tenantId: extOnboarding.tenant_id,
      licenseId: extOnboarding.license_id,
      slug: "atelier-brera-milano",
      plan: "standard",
      aiAssistantEnabled: false,
    },
  };

  fs.writeFileSync(SEED_MANIFEST_PATH, JSON.stringify(manifest, null, 2), "utf8");
  console.log("Manifest salvato in:", SEED_MANIFEST_PATH);
  await rlsPool.end();
}

main().catch(async (err) => {
  console.error("Seed fallito:", err);
  await rlsPool.end();
  process.exit(1);
});
