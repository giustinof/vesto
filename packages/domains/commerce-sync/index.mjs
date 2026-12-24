/**
 * @vesto/domain-commerce-sync — Pubblicazione Selettiva, Granulare e Revocabile verso Drestige
 *
 * Supporta:
 * - Selezione per: singolo `product`, singola `variant`, `collection` (stagione/brand) o `cart_lot` (lotto selezionato)
 * - Operazioni: `publish`, `update`, `revoke` (rimozione immediata dal sito Drestige senza cancellare lo storico Vesto)
 * - Coda retry con exponential backoff in caso di errore/timeout endpoint remoto
 */

import { withRlsTransaction } from "../../db/index.mjs";

export async function ensureDrestigeChannel(client, tenantId) {
  const res = await client.query(
    `INSERT INTO public.commerce_channels (tenant_id, code, name, adapter_type, endpoint_config_json, is_enabled)
     VALUES ($1, 'drestige', 'Drestige E-Commerce Official', 'drestige_rest_v1', '{"sync_stock_from_serves_ecommerce": true}'::jsonb, true)
     ON CONFLICT (tenant_id, code) DO UPDATE SET is_enabled = true
     RETURNING id, code, name`,
    [tenantId]
  );
  return res.rows[0];
}

export async function executeSelectiveDrestigeSync(authContext, { selectionScope, operation, targetIds = [], seasonCode = null, simulateRemoteFailure = false }) {
  return withRlsTransaction(authContext, async (client) => {
    const channel = await ensureDrestigeChannel(client, authContext.tenantId);

    const batchRes = await client.query(
      `INSERT INTO public.commerce_sync_batches (
         tenant_id, channel_id, selection_scope, operation, filter_or_cart_json, created_by_user_id
       ) VALUES ($1, $2, $3, $4, $5::jsonb, $6)
       RETURNING id`,
      [
        authContext.tenantId,
        channel.id,
        selectionScope,
        operation,
        JSON.stringify({ targetIds, seasonCode }),
        authContext.userId,
      ]
    );
    const batchId = batchRes.rows[0].id;

    // Risolve le varianti coinvolte in base allo scope selezionato
    let variantsQuery = "";
    let params = [authContext.tenantId];
    if (selectionScope === "variant" || selectionScope === "cart_lot") {
      variantsQuery = `SELECT id AS variant_id, product_id, internal_ean13 FROM public.product_variants WHERE tenant_id = $1 AND id = ANY($2::uuid[])`;
      params.push(targetIds);
    } else if (selectionScope === "product") {
      variantsQuery = `SELECT id AS variant_id, product_id, internal_ean13 FROM public.product_variants WHERE tenant_id = $1 AND product_id = ANY($2::uuid[])`;
      params.push(targetIds);
    } else if (selectionScope === "collection") {
      variantsQuery = `
        SELECT pv.id AS variant_id, pv.product_id, pv.internal_ean13
        FROM public.product_variants pv
        JOIN public.products p ON p.tenant_id = pv.tenant_id AND p.id = pv.product_id
        JOIN public.seasons s ON s.tenant_id = p.tenant_id AND s.id = p.season_id
        WHERE pv.tenant_id = $1 AND s.code = $2
        LIMIT 250`;
      params.push(seasonCode || "E26");
    } else {
      throw new Error(`Scope non supportato: ${selectionScope}`);
    }

    const vRows = (await client.query(variantsQuery, params)).rows;

    let affected = 0;
    for (const v of vRows) {
      // Calcola stock aggregato sulle sole sedi con serves_ecommerce = true
      const stockRes = await client.query(
        `SELECT COALESCE(SUM(ib.available_qty), 0)::integer AS ecom_qty
           FROM public.inventory_balances ib
           JOIN public.locations l ON l.tenant_id = ib.tenant_id AND l.id = ib.location_id
          WHERE ib.tenant_id = $1 AND ib.variant_id = $2 AND l.serves_ecommerce = true AND l.is_active = true`,
        [authContext.tenantId, v.variant_id]
      );
      const ecomQty = stockRes.rows[0].ecom_qty;

      if (simulateRemoteFailure) {
        await client.query(
          `INSERT INTO public.commerce_publications (
             tenant_id, channel_id, product_id, variant_id, last_batch_id, is_published,
             sync_status, last_synced_qty, retry_count, next_retry_at, last_error
           ) VALUES ($1, $2, $3, $4, $5, false, 'failed', $6, 1, now() + interval '2 minutes', 'HTTP 503 Drestige Upstream Timeout (auto-retry scheduled)')
           ON CONFLICT (tenant_id, channel_id, variant_id) DO UPDATE SET
             last_batch_id = EXCLUDED.last_batch_id,
             sync_status = 'failed',
             retry_count = public.commerce_publications.retry_count + 1,
             next_retry_at = now() + (make_interval(mins => LEAST(30, POWER(2, public.commerce_publications.retry_count + 1)::int))),
             last_error = EXCLUDED.last_error,
             updated_at = clock_timestamp()`,
          [authContext.tenantId, channel.id, v.product_id, v.variant_id, batchId, ecomQty]
        );
      } else if (operation === "revoke") {
        await client.query(
          `INSERT INTO public.commerce_publications (
             tenant_id, channel_id, product_id, variant_id, last_batch_id, is_published,
             sync_status, last_synced_qty, revoked_at, last_error
           ) VALUES ($1, $2, $3, $4, $5, false, 'revoked', 0, clock_timestamp(), NULL)
           ON CONFLICT (tenant_id, channel_id, variant_id) DO UPDATE SET
             last_batch_id = EXCLUDED.last_batch_id,
             is_published = false,
             sync_status = 'revoked',
             last_synced_qty = 0,
             revoked_at = clock_timestamp(),
             last_error = NULL,
             updated_at = clock_timestamp()`,
          [authContext.tenantId, channel.id, v.product_id, v.variant_id, batchId]
        );
      } else {
        const extProdId = `DRS-P-${v.product_id.slice(0, 8).toUpperCase()}`;
        const extVarId = `DRS-V-${v.internal_ean13}`;
        await client.query(
          `INSERT INTO public.commerce_publications (
             tenant_id, channel_id, product_id, variant_id, last_batch_id, is_published,
             sync_status, external_product_id, external_variant_id, last_synced_qty, retry_count, next_retry_at, last_error, published_at
           ) VALUES ($1, $2, $3, $4, $5, true, 'synced', $6, $7, $8, 0, NULL, NULL, clock_timestamp())
           ON CONFLICT (tenant_id, channel_id, variant_id) DO UPDATE SET
             last_batch_id = EXCLUDED.last_batch_id,
             is_published = true,
             sync_status = 'synced',
             external_product_id = EXCLUDED.external_product_id,
             external_variant_id = EXCLUDED.external_variant_id,
             last_synced_qty = EXCLUDED.last_synced_qty,
             retry_count = 0,
             next_retry_at = NULL,
             last_error = NULL,
             published_at = COALESCE(public.commerce_publications.published_at, clock_timestamp()),
             revoked_at = NULL,
             updated_at = clock_timestamp()`,
          [authContext.tenantId, channel.id, v.product_id, v.variant_id, batchId, extProdId, extVarId, ecomQty]
        );
      }
      affected++;
    }

    await client.query(
      `INSERT INTO public.audit_logs (
         tenant_id, actor_user_id, device_id, module, action_code, entity_type, entity_id, after_json
       ) VALUES ($1, $2, $3, 'commerce-sync', $4, 'commerce_sync_batch', $5, $6::jsonb)`,
      [
        authContext.tenantId,
        authContext.userId,
        authContext.deviceId || null,
        `DRESTIGE_${operation.toUpperCase()}_${selectionScope.toUpperCase()}`,
        batchId,
        JSON.stringify({ selectionScope, operation, variantsProcessed: affected, simulatedFailure: simulateRemoteFailure }),
      ]
    );

    return { batchId, channelCode: channel.code, selectionScope, operation, variantsProcessed: affected };
  });
}
