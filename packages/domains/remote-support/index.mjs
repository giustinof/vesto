/**
 * @vesto/domain-remote-support — Heartbeat Telemetrico, Support Bundle Sanitizzato 1-Click
 * & Sessioni di Assistenza Remota Opt-In (OTP monouso, TTL 15-30 min, Kill-Switch + Audit Log)
 */

import crypto from "node:crypto";
import { withRlsTransaction } from "../../db/index.mjs";
import { sanitizeDiagnosticPayload } from "../../shared-types/index.mjs";

export async function recordDeviceHeartbeat(authContext, payload) {
  return withRlsTransaction(authContext, async (client) => {
    const serverNow = new Date();
    const clientClock = payload.client_clock_utc ? new Date(payload.client_clock_utc) : serverNow;
    const skewMs = clientClock.getTime() - serverNow.getTime();

    const clockCheck = await client.query(
      "SELECT public.rpc_validate_device_clock_and_touch($1, $2, $3) AS touch",
      [authContext.tenantId, authContext.deviceId, clientClock.toISOString()]
    );
    const touchResult = clockCheck.rows[0].touch;

    const hb = await client.query(
      `INSERT INTO public.device_heartbeats (
         tenant_id, device_id, app_version, build_commit, network_online, sync_state,
         sqlite_outbox_pending_count, sqlite_oldest_pending_at, scanner_status, printer_status,
         client_clock_utc, clock_skew_ms, telemetry_meta_json
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb)
       RETURNING id, server_received_at`,
      [
        authContext.tenantId,
        authContext.deviceId,
        payload.app_version || "0.1.0",
        payload.build_commit || "local",
        payload.network_online !== false,
        payload.sync_state || "synced",
        Number(payload.sqlite_outbox_pending_count || 0),
        payload.sqlite_oldest_pending_at || null,
        payload.scanner_status || "connected",
        payload.printer_status || "ready",
        clientClock.toISOString(),
        skewMs,
        JSON.stringify(payload.telemetry_meta_json || {}),
      ]
    );

    return {
      heartbeatId: hb.rows[0].id,
      serverReceivedAt: hb.rows[0].server_received_at,
      clockSkewMs: skewMs,
      deviceHealth: touchResult,
    };
  });
}

export async function createSanitizedSupportBundle(authContext, rawDiagnosticContext) {
  const { sanitized, redactionReport } = sanitizeDiagnosticPayload(rawDiagnosticContext);
  const serialized = JSON.stringify({ bundleVersion: 1, sanitized }, null, 2);
  const sha256 = crypto.createHash("sha256").update(serialized, "utf8").digest("hex");
  const byteSize = Buffer.byteLength(serialized, "utf8");
  const storagePath = `tenants/${authContext.tenantId}/support-bundles/${Date.now()}-${sha256.slice(0, 10)}.json`;

  const row = await withRlsTransaction(authContext, async (client) => {
    const ins = await client.query(
      `INSERT INTO public.diagnostic_bundles (
         tenant_id, device_id, created_by_user_id, storage_path, sha256_checksum, byte_size, redaction_report_json
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
       RETURNING id, created_at, expires_at`,
      [
        authContext.tenantId,
        authContext.deviceId,
        authContext.userId,
        storagePath,
        sha256,
        byteSize,
        JSON.stringify(redactionReport),
      ]
    );

    await client.query(
      `INSERT INTO public.audit_logs (
         tenant_id, actor_user_id, device_id, module, action_code, entity_type, entity_id, after_json
       ) VALUES ($1, $2, $3, 'remote-support', 'SUPPORT_BUNDLE_GENERATED', 'diagnostic_bundle', $4, $5::jsonb)`,
      [
        authContext.tenantId,
        authContext.userId,
        authContext.deviceId,
        ins.rows[0].id,
        JSON.stringify({ sha256, byteSize, redactionReport }),
      ]
    );

    return ins.rows[0];
  });

  return {
    bundleId: row.id,
    storagePath,
    sha256,
    byteSize,
    redactionReport,
    sanitizedPayload: sanitized,
    expiresAt: row.expires_at,
  };
}

/**
 * Genera una sessione di assistenza remota SOLO opt-in dal negozio con OTP monouso (15-30 min).
 */
export async function issueOptInSupportOtp(authContext, { ttlMinutes = 15, scope = "read_only_diagnostics", locationId = null }) {
  const clampedTtl = Math.min(Math.max(Number(ttlMinutes || 15), 15), 30);
  const otpDigits = `${crypto.randomInt(100, 999)}-${crypto.randomInt(100, 999)}`;
  const otpPlain = `VST-${otpDigits}`;
  const otpSha256 = crypto.createHash("sha256").update(otpPlain).digest("hex");

  const session = await withRlsTransaction(authContext, async (client) => {
    const res = await client.query(
      `INSERT INTO public.remote_support_sessions (
         tenant_id, location_id, device_id, requested_by_user_id, otp_code_sha256, scope, status, expires_at
       ) VALUES ($1, $2, $3, $4, $5, $6, 'pending', now() + make_interval(mins => $7))
       RETURNING id, scope, status, created_at, expires_at`,
      [
        authContext.tenantId,
        locationId,
        authContext.deviceId || null,
        authContext.userId,
        otpSha256,
        scope,
        clampedTtl,
      ]
    );

    await client.query(
      `INSERT INTO public.audit_logs (
         tenant_id, actor_user_id, device_id, module, action_code, entity_type, entity_id, after_json
       ) VALUES ($1, $2, $3, 'remote-support', 'REMOTE_SUPPORT_OTP_ISSUED', 'remote_support_session', $4, $5::jsonb)`,
      [
        authContext.tenantId,
        authContext.userId,
        authContext.deviceId || null,
        res.rows[0].id,
        JSON.stringify({ scope, ttlMinutes: clampedTtl, expiresAt: res.rows[0].expires_at }),
      ]
    );

    return res.rows[0];
  });

  return {
    sessionId: session.id,
    oneTimeCode: otpPlain, // Mostrato UNA SOLA VOLTA all'operatore del negozio, mai persistito in chiaro!
    scope: session.scope,
    status: session.status,
    expiresAt: session.expires_at,
  };
}

export async function terminateRemoteSupportSession(authContext, sessionId, reason = "Terminata dal negozio (Kill-Switch)") {
  return withRlsTransaction(authContext, async (client) => {
    const res = await client.query(
      `UPDATE public.remote_support_sessions
          SET status = 'revoked',
              ended_at = clock_timestamp(),
              termination_reason = $3
        WHERE tenant_id = $1 AND id = $2
        RETURNING id, status, ended_at`,
      [authContext.tenantId, sessionId, reason]
    );
    if (res.rowCount === 0) throw new Error("Sessione di supporto non trovata");

    await client.query(
      `INSERT INTO public.audit_logs (
         tenant_id, actor_user_id, device_id, module, action_code, entity_type, entity_id, after_json
       ) VALUES ($1, $2, $3, 'remote-support', 'REMOTE_SUPPORT_TERMINATED', 'remote_support_session', $4, $5::jsonb)`,
      [
        authContext.tenantId,
        authContext.userId,
        authContext.deviceId || null,
        sessionId,
        JSON.stringify({ status: "revoked", reason }),
      ]
    );
    return res.rows[0];
  });
}
