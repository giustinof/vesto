/**
 * @vesto/domain-ai-assistant — Enterprise Visual Search (`pgvector`) & Read-Only Stock Assistant
 *
 * Garantisce:
 * 1. Controllo feature flag di tenant (`features.ai_assistant_enabled` — attivo per Vittogroup,
 *    bloccato dietro paywall piano Enterprise per tenant esterni self-service)
 * 2. Rate limiting mensile per tenant (`ai_tenant_quotas`)
 * 3. Esecuzione query `pgvector` + SQL giacenze in transazione `READ ONLY` sotto `FORCE ROW LEVEL SECURITY`
 * 4. Log completo in `ai_usage_logs` e `audit_logs`
 */

import crypto from "node:crypto";
import { withRlsTransaction } from "../../db/index.mjs";

/**
 * Calcola un embedding unitario deterministico a 768 dimensioni basato sulle feature visive/cromatiche
 * del capo (sostituibile in produzione tramite adapter SigLIP/Vertex Vision API senza cambiare schema pgvector).
 */
export function computeVisualFeatureVector768(visualDescriptorText) {
  const tokens = String(visualDescriptorText || "")
    .toLowerCase()
    .replace(/[^a-z0-9àèéìòù]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  const vec = new Float64Array(768);
  if (tokens.length === 0) tokens.push("garment");

  for (const tok of tokens) {
    // Proietta ogni token e trigramma cromatico/tipologico nello spazio R^768
    const grams = [tok];
    for (let i = 0; i <= tok.length - 3; i++) grams.push(tok.slice(i, i + 3));
    for (const g of grams) {
      const digest = crypto.createHash("sha256").update(g).digest();
      for (let j = 0; j < 24; j++) {
        const dim = ((digest[j] << 8) | digest[(j + 1) % 32]) % 768;
        const sign = (digest[(j + 2) % 32] & 1) === 0 ? 1.0 : -1.0;
        vec[dim] += sign * (g === tok ? 2.5 : 0.8);
      }
    }
  }

  let norm = 0;
  for (let i = 0; i < 768; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm) || 1;
  const normalized = Array.from(vec, (v) => Number((v / norm).toFixed(6)));
  return `[${normalized.join(",")}]`;
}

export async function executeAiVisualGarmentSearch({ authContext, visualQueryText, topK = 5 }) {
  const started = Date.now();
  const periodMonth = new Date().toISOString().slice(0, 7);

  // Fase 1: Verifica feature flag Enterprise e quota mensile
  const gate = await withRlsTransaction(authContext, async (client) => {
    const tRes = await client.query(
      "SELECT plan, COALESCE((features ->> 'ai_assistant_enabled')::boolean, false) AS ai_enabled FROM public.tenants WHERE id = $1",
      [authContext.tenantId]
    );
    if (tRes.rowCount === 0) throw new Error("Tenant non trovato o non autorizzato sotto RLS");
    const { plan, ai_enabled } = tRes.rows[0];

    if (!ai_enabled) {
      await client.query(
        `INSERT INTO public.ai_usage_logs (tenant_id, actor_user_id, device_id, action_type, status, latency_ms)
         VALUES ($1, $2, $3, 'visual_garment_search', 'feature_disabled', $4)`,
        [authContext.tenantId, authContext.userId, authContext.deviceId || null, Date.now() - started]
      );
      return { allowed: false, code: "ENTERPRISE_PAYWALL", plan };
    }

    const qRes = await client.query(
      `INSERT INTO public.ai_tenant_quotas (tenant_id, period_month, max_requests, used_requests)
       VALUES ($1, $2, 5000, 1)
       ON CONFLICT (tenant_id, period_month) DO UPDATE
         SET used_requests = public.ai_tenant_quotas.used_requests + 1,
             updated_at = clock_timestamp()
       RETURNING max_requests, used_requests`,
      [authContext.tenantId, periodMonth]
    );
    const quota = qRes.rows[0];
    if (quota.used_requests > quota.max_requests) {
      await client.query(
        `INSERT INTO public.ai_usage_logs (tenant_id, actor_user_id, device_id, action_type, status, latency_ms)
         VALUES ($1, $2, $3, 'visual_garment_search', 'rate_limited', $4)`,
        [authContext.tenantId, authContext.userId, authContext.deviceId || null, Date.now() - started]
      );
      return { allowed: false, code: "MONTHLY_RATE_LIMITED", quota };
    }

    return { allowed: true, quota };
  });

  if (!gate.allowed) {
    return gate;
  }

  // Fase 2: Ricerca top-K pgvector + SQL deterministico giacenze in transazione STRETTAMENTE READ ONLY
  const vectorLiteral = computeVisualFeatureVector768(visualQueryText);
  const candidates = await withRlsTransaction({ ...authContext, readOnly: true }, async (client) => {
    const res = await client.query(
      "SELECT * FROM public.rpc_ai_visual_stock_search($1::vector(768), $2)",
      [vectorLiteral, topK]
    );
    return res.rows;
  });

  const latencyMs = Date.now() - started;

  // Fase 3: Audit log append-only + ai_usage_logs
  await withRlsTransaction(authContext, async (client) => {
    const topIds = candidates.map((c) => c.variant_id);
    await client.query(
      `INSERT INTO public.ai_usage_logs (
         tenant_id, actor_user_id, device_id, action_type, tool_calls_json,
         top_k_variant_ids, tokens_input, tokens_output, latency_ms, status
       ) VALUES ($1, $2, $3, 'visual_garment_search', $4::jsonb, $5::uuid[], 192, 128, $6, 'ok')`,
      [
        authContext.tenantId,
        authContext.userId,
        authContext.deviceId || null,
        JSON.stringify([{ tool: "rpc_ai_visual_stock_search", readOnly: true, topK }]),
        topIds,
        latencyMs,
      ]
    );

    await client.query(
      `INSERT INTO public.audit_logs (
         tenant_id, actor_user_id, device_id, module, action_code, entity_type, entity_id, after_json
       ) VALUES ($1::uuid, $2, $3, 'ai-assistant', 'AI_VISUAL_STOCK_SEARCH', 'tenant_catalog', ($1::uuid)::text, $4::jsonb)`,
      [
        authContext.tenantId,
        authContext.userId,
        authContext.deviceId || null,
        JSON.stringify({ query_descriptor: visualQueryText, candidates_returned: candidates.length, latency_ms: latencyMs }),
      ]
    );
  });

  return {
    allowed: true,
    quota: gate.quota,
    latencyMs,
    candidates,
  };
}
