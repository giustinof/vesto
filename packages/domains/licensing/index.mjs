/**
 * @vesto/domain-licensing — Anti-Evasion Device Licensing & Ed25519 Rolling Lease Engine
 *
 * Implementa:
 * 1. Coppia di chiavi asimmetriche Ed25519 per dispositivo + coppia master server Ed25519
 * 2. Firma canonica deterministica del lease con scadenza mobile (rolling renewal, MAI cron 00:00)
 * 3. Verifica locale offline della firma Ed25519, del grace period (48-72h) e dell'anti-rollback clock
 * 4. Stato `clock_tampered` con blocco immediato sia locale che lato server
 * 5. Revoca immediata alla prima interazione online utile
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(MODULE_DIR, "../../..");
const DEV_KEY_FILE = path.join(REPO_ROOT, "data/.server-ed25519-keypair.json");

function loadOrCreateServerMasterKeypair() {
  if (process.env.VESTO_LICENSE_SIGNING_PRIVKEY_PEM && process.env.NEXT_PUBLIC_VESTO_LICENSE_VERIFY_PUBKEY_PEM) {
    return {
      privateKeyPem: process.env.VESTO_LICENSE_SIGNING_PRIVKEY_PEM,
      publicKeyPem: process.env.NEXT_PUBLIC_VESTO_LICENSE_VERIFY_PUBKEY_PEM,
    };
  }
  if (fs.existsSync(DEV_KEY_FILE)) {
    return JSON.parse(fs.readFileSync(DEV_KEY_FILE, "utf8"));
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const pair = {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }),
  };
  fs.mkdirSync(path.dirname(DEV_KEY_FILE), { recursive: true });
  fs.writeFileSync(DEV_KEY_FILE, JSON.stringify(pair, null, 2), { mode: 0o600 });
  return pair;
}

export function getServerVerifyPublicKeyPem() {
  return loadOrCreateServerMasterKeypair().publicKeyPem;
}

/**
 * Simula la generazione della coppia asimmetrica Ed25519 nell'OS Keychain / Keystore / Secure Enclave
 */
export function generateDeviceAsymmetricKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const publicKeyBase64 = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" });
  return { publicKeyBase64, privateKeyPem };
}

export function canonicalizeJson(obj) {
  if (obj === null || typeof obj !== "object") return JSON.stringify(obj);
  if (Array.isArray(obj)) return `[${obj.map(canonicalizeJson).join(",")}]`;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(obj[k])}`).join(",")}}`;
}

/**
 * Emette o rinnova un lease firmato Ed25519 con finestra mobile (rolling window, nessun reset a mezzanotte).
 */
export function signRollingDeviceLease({
  tenantId,
  licenseId,
  deviceId,
  appType,
  locationId,
  devicePublicKeyBase64,
  offlineGraceHours = 72,
  maxClockRollbackSec = 300,
  features = {},
  serverNow = new Date(),
}) {
  const { privateKeyPem, publicKeyPem } = loadOrCreateServerMasterKeypair();
  const issuedMs = serverNow.getTime();
  const renewAfter = new Date(issuedMs + 15 * 60 * 1000); // Rinnovo consigliato dopo 15m di attività online
  const graceUntil = new Date(issuedMs + offlineGraceHours * 3600 * 1000); // Finestra mobile 48-72h da ORA

  const payload = {
    v: 1,
    lease_id: crypto.randomUUID(),
    tenant_id: tenantId,
    license_id: licenseId,
    device_id: deviceId,
    app_type: appType,
    location_id: locationId,
    device_pubkey_sha256: crypto.createHash("sha256").update(devicePublicKeyBase64).digest("hex"),
    issued_server_time: serverNow.toISOString(),
    last_seen_server_time: serverNow.toISOString(),
    online_renew_after: renewAfter.toISOString(),
    offline_grace_until: graceUntil.toISOString(),
    max_clock_rollback_sec: maxClockRollbackSec,
    features,
    nonce: crypto.randomBytes(8).toString("hex"),
  };

  const canonical = canonicalizeJson(payload);
  const signatureBase64 = crypto
    .sign(null, Buffer.from(canonical, "utf8"), privateKeyPem)
    .toString("base64");

  return {
    payload,
    canonical,
    signatureBase64,
    verifyPublicKeyPem: publicKeyPem,
  };
}

/**
 * Verifica locale offline del lease Ed25519 su Desktop (Tauri) o Mobile (Capacitor),
 * incluso controllo anti-rollback orologio rispetto all'high-water mark locale.
 */
export function verifyLeaseOffline({
  payload,
  signatureBase64,
  verifyPublicKeyPem,
  localClockUtc = new Date(),
  highWaterMarkUtc = null,
}) {
  const canonical = canonicalizeJson(payload);
  const sigValid = crypto.verify(
    null,
    Buffer.from(canonical, "utf8"),
    verifyPublicKeyPem,
    Buffer.from(signatureBase64, "base64")
  );

  if (!sigValid) {
    return { valid: false, status: "invalid_signature", reason: "Firma crittografica Ed25519 del lease non valida" };
  }

  const localMs = localClockUtc.getTime();
  const serverLastSeenMs = Date.parse(payload.last_seen_server_time);
  const hwmMs = highWaterMarkUtc ? Math.max(serverLastSeenMs, Date.parse(highWaterMarkUtc)) : serverLastSeenMs;
  const toleranceMs = (payload.max_clock_rollback_sec || 300) * 1000;

  // Controllo anti-rollback orologio -> stato clock_tampered immediato!
  if (localMs < hwmMs - toleranceMs) {
    return {
      valid: false,
      status: "clock_tampered",
      reason: `Rollback orologio rilevato: clock locale (${localClockUtc.toISOString()}) antecedente a last_seen_server_time (${new Date(hwmMs).toISOString()})`,
      newHighWaterMarkUtc: new Date(hwmMs).toISOString(),
    };
  }

  const graceUntilMs = Date.parse(payload.offline_grace_until);
  if (localMs > graceUntilMs) {
    return {
      valid: false,
      status: "grace_expired",
      reason: `Grace period offline scaduto il ${payload.offline_grace_until}. Riconnettere il dispositivo per rinnovare il lease.`,
      newHighWaterMarkUtc: new Date(Math.max(localMs, hwmMs)).toISOString(),
    };
  }

  return {
    valid: true,
    status: "active",
    remainingGraceHours: Number(((graceUntilMs - localMs) / 3600000).toFixed(2)),
    needsBackgroundRenew: localMs >= Date.parse(payload.online_renew_after),
    newHighWaterMarkUtc: new Date(Math.max(localMs, hwmMs)).toISOString(),
  };
}
