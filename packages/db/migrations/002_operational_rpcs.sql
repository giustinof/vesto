-- ============================================================================
-- VESTO — Additional Atomic Transactional RPCs (Supabase / PostgreSQL)
-- Onboarding Self-Service, POS Sale/Return/Exchange, Barcode Lookup & Remote Support
-- ============================================================================

BEGIN;
SET LOCAL search_path = vesto, extensions, pg_catalog;

-- 1. Provisioning atomico Onboarding Self-Service per nuovi negozi esterni (senza interventi codice)
CREATE OR REPLACE FUNCTION vesto.rpc_complete_tenant_onboarding(
    p_owner_user_id uuid,
    p_owner_email text,
    p_owner_full_name text,
    p_slug text,
    p_legal_name text,
    p_display_name text,
    p_plan vesto.tenant_plan,
    p_gs1_prefix char(3),
    p_initial_ean_seq bigint,
    p_offline_grace_hours integer,
    p_locations_json jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = vesto, extensions, pg_temp
AS $$
DECLARE
    v_tenant_id uuid;
    v_license_id uuid;
    v_price_list_id uuid;
    v_loc jsonb;
    v_loc_id uuid;
    v_first_store_id uuid;
    v_ai_enabled boolean := (p_plan = 'enterprise');
BEGIN
    INSERT INTO vesto.profiles (user_id, email, full_name)
    VALUES (p_owner_user_id, p_owner_email, p_owner_full_name)
    ON CONFLICT (user_id) DO UPDATE
       SET full_name = EXCLUDED.full_name;

    INSERT INTO vesto.tenants (slug, legal_name, display_name, plan, status, features)
    VALUES (
        lower(trim(p_slug)),
        trim(p_legal_name),
        trim(p_display_name),
        p_plan,
        'active',
        jsonb_build_object(
            'ai_assistant_enabled', v_ai_enabled,
            'drestige_sync_enabled', (p_plan IN ('pro', 'enterprise')),
            'nas_archival_enabled', false,
            'atelier_cutover_enabled', true
        )
    )
    RETURNING id INTO v_tenant_id;

    INSERT INTO vesto.tenant_ean_policies (tenant_id, gs1_internal_prefix, last_allocated_seq)
    VALUES (v_tenant_id, p_gs1_prefix, GREATEST(COALESCE(p_initial_ean_seq, 0), 0));

    INSERT INTO vesto.tenant_memberships (tenant_id, user_id, role, all_locations, is_active)
    VALUES (v_tenant_id, p_owner_user_id, 'owner', true, true);

    FOR v_loc IN SELECT * FROM jsonb_array_elements(p_locations_json)
    LOOP
        INSERT INTO vesto.locations (
            tenant_id, code, name, location_type, serves_ecommerce, is_active
        ) VALUES (
            v_tenant_id,
            upper(trim(v_loc ->> 'code')),
            trim(v_loc ->> 'name'),
            COALESCE((v_loc ->> 'location_type')::vesto.location_type, 'store'),
            COALESCE((v_loc ->> 'serves_ecommerce')::boolean, false),
            true
        )
        RETURNING id INTO v_loc_id;

        IF COALESCE((v_loc ->> 'location_type'), 'store') = 'store' THEN
            IF v_first_store_id IS NULL THEN
                v_first_store_id := v_loc_id;
            END IF;
            INSERT INTO vesto.pos_registers (tenant_id, location_id, code, name)
            VALUES (v_tenant_id, v_loc_id, 'CASSA-01', 'Cassa Principale ' || trim(v_loc ->> 'code'));
        END IF;
    END LOOP;

    INSERT INTO vesto.price_lists (tenant_id, code, name, is_default_retail, is_default_ecommerce)
    VALUES (v_tenant_id, 'RETAIL', 'Listino Boutique Principale', true, true)
    RETURNING id INTO v_price_list_id;

    INSERT INTO vesto.label_templates (
        tenant_id, name, shape, width_mm, height_mm, printer_dpi, is_default, layout_schema_json
    ) VALUES (
        v_tenant_id,
        'Cartellino Boutique Standard 50x30mm',
        'rectangle',
        50.00,
        30.00,
        203,
        true,
        jsonb_build_object(
            'fields', jsonb_build_array('brand', 'model_code', 'variant_code', 'color_label', 'size_code', 'retail_price', 'internal_ean13'),
            'show_price', true,
            'barcode_symbology', 'EAN13'
        )
    );

    INSERT INTO vesto.licenses (
        tenant_id, license_code, plan, max_devices, offline_grace_hours, status
    ) VALUES (
        v_tenant_id,
        'VST-' || upper(substring(replace(v_tenant_id::text, '-', '') FROM 1 FOR 10)),
        p_plan,
        CASE p_plan WHEN 'enterprise' THEN 25 WHEN 'pro' THEN 10 ELSE 4 END,
        LEAST(GREATEST(COALESCE(p_offline_grace_hours, 72), 24), 168),
        'active'
    )
    RETURNING id INTO v_license_id;

    INSERT INTO vesto.onboarding_progress (tenant_id, current_step, completed_steps, completed_at)
    VALUES (v_tenant_id, 7, ARRAY[1,2,3,4,5,6,7]::smallint[], clock_timestamp());

    INSERT INTO vesto.audit_logs (
        tenant_id, actor_user_id, module, action_code, entity_type, entity_id, after_json
    ) VALUES (
        v_tenant_id, p_owner_user_id, 'onboarding', 'TENANT_ONBOARDED_SELF_SERVICE',
        'tenant', v_tenant_id::text,
        jsonb_build_object('slug', lower(trim(p_slug)), 'plan', p_plan, 'gs1_prefix', p_gs1_prefix)
    );

    RETURN jsonb_build_object(
        'tenant_id', v_tenant_id,
        'license_id', v_license_id,
        'default_price_list_id', v_price_list_id,
        'first_store_id', v_first_store_id,
        'ai_assistant_enabled', v_ai_enabled
    );
END;
$$;

-- 2. Risoluzione O(1) Barcode (sia internal_ean13 immutabile sia alias fornitore/Atelier) sotto RLS
CREATE OR REPLACE FUNCTION vesto.rpc_resolve_barcode(p_barcode text)
RETURNS TABLE (
    variant_id uuid,
    product_id uuid,
    brand_name text,
    season_code text,
    model_code text,
    product_name text,
    variant_code text,
    color_label text,
    size_code text,
    internal_ean13 char(13),
    matched_via text,
    retail_price_cents bigint,
    sale_price_cents bigint,
    locations_stock_json jsonb
)
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
    WITH matched AS (
        SELECT pv.id AS vid, 'internal_ean13'::text AS via
          FROM vesto.product_variants pv
         WHERE pv.tenant_id = vesto_auth.current_tenant_id()
           AND pv.internal_ean13 = trim(p_barcode)
           AND pv.is_active = true
        UNION ALL
        SELECT vb.variant_id AS vid, ('alias:' || vb.source_label)::text AS via
          FROM vesto.variant_barcodes vb
          JOIN vesto.product_variants pv
            ON pv.tenant_id = vb.tenant_id AND pv.id = vb.variant_id
         WHERE vb.tenant_id = vesto_auth.current_tenant_id()
           AND vb.barcode_value = trim(p_barcode)
           AND pv.is_active = true
         LIMIT 1
    )
    SELECT
        pv.id AS variant_id,
        p.id AS product_id,
        b.name AS brand_name,
        s.code::text AS season_code,
        pv.model_code::text,
        p.name AS product_name,
        pv.variant_code::text,
        pv.color_label,
        pv.size_code::text,
        pv.internal_ean13,
        m.via AS matched_via,
        COALESCE(vp.list_price_cents, 0) AS retail_price_cents,
        vp.sale_price_cents,
        COALESCE(
            (
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'location_id', l.id,
                        'location_code', l.code,
                        'location_name', l.name,
                        'location_type', l.location_type,
                        'on_hand_qty', ib.on_hand_qty,
                        'available_qty', ib.available_qty
                    )
                    ORDER BY l.location_type DESC, l.code ASC
                )
                FROM vesto.inventory_balances ib
                JOIN vesto.locations l
                  ON l.tenant_id = ib.tenant_id AND l.id = ib.location_id
                WHERE ib.tenant_id = pv.tenant_id
                  AND ib.variant_id = pv.id
                  AND l.is_active = true
            ),
            '[]'::jsonb
        ) AS locations_stock_json
    FROM matched m
    JOIN vesto.product_variants pv
      ON pv.tenant_id = vesto_auth.current_tenant_id() AND pv.id = m.vid
    JOIN vesto.products p
      ON p.tenant_id = pv.tenant_id AND p.id = pv.product_id
    JOIN vesto.brands b
      ON b.tenant_id = p.tenant_id AND b.id = p.brand_id
    JOIN vesto.seasons s
      ON s.tenant_id = p.tenant_id AND s.id = p.season_id
    LEFT JOIN LATERAL (
        SELECT vpr.list_price_cents, vpr.sale_price_cents
          FROM vesto.variant_prices vpr
          JOIN vesto.price_lists pl
            ON pl.tenant_id = vpr.tenant_id AND pl.id = vpr.price_list_id
         WHERE vpr.tenant_id = pv.tenant_id
           AND vpr.variant_id = pv.id
         ORDER BY pl.is_default_retail DESC
         LIMIT 1
    ) vp ON true;
$$;

-- 3. Registrazione Atomica e Idempotente Transazione Vesto Cassa (NON FISCALE: vendita, reso, scambio)
-- Supporta pienamente il replay dalla coda offline SQLite tramite client_tx_uuid!
CREATE OR REPLACE FUNCTION vesto.rpc_record_pos_transaction(
    p_tenant_id uuid,
    p_location_id uuid,
    p_register_id uuid,
    p_cassa_device_id uuid,
    p_client_tx_uuid uuid,
    p_tx_type vesto.pos_tx_type,
    p_payment_method_tag text,
    p_occurred_offline boolean,
    p_occurred_at timestamptz,
    p_customer_id uuid,
    p_origin_tx_id uuid,
    p_lines_json jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = vesto, extensions, pg_temp
AS $$
DECLARE
    v_existing_id uuid;
    v_existing_num text;
    v_tx_id uuid;
    v_tx_num text;
    v_gross bigint := 0;
    v_disc bigint := 0;
    v_net bigint := 0;
    v_item jsonb;
    v_idx smallint := 0;
    v_dir smallint;
    v_qty integer;
    v_unit bigint;
    v_ldisc bigint;
    v_lnet bigint;
    v_vid uuid;
    v_new_balance integer;
    v_mov_type vesto.inventory_movement_type;
    v_reconcile_alerts integer := 0;
BEGIN
    IF p_tenant_id IS DISTINCT FROM vesto_auth.current_tenant_id() THEN
        RAISE EXCEPTION 'Tenant context mismatch' USING ERRCODE = '42501';
    END IF;

    IF NOT vesto_auth.has_location_access(
        p_tenant_id,
        p_location_id,
        ARRAY['owner', 'admin', 'store_manager', 'cashier']::vesto.app_role[]
    ) THEN
        RAISE EXCEPTION 'User lacks POS permission for location %', p_location_id USING ERRCODE = '42501';
    END IF;

    IF NOT vesto_auth.is_calling_device_healthy(p_tenant_id) THEN
        RAISE EXCEPTION 'Calling device is revoked or clock_tampered' USING ERRCODE = '42501';
    END IF;

    -- Idempotenza per replay outbox SQLite offline
    SELECT id, tx_number INTO v_existing_id, v_existing_num
      FROM vesto.pos_transactions
     WHERE tenant_id = p_tenant_id AND client_tx_uuid = p_client_tx_uuid;

    IF v_existing_id IS NOT NULL THEN
        RETURN jsonb_build_object(
            'tx_id', v_existing_id,
            'tx_number', v_existing_num,
            'idempotent_replay', true
        );
    END IF;

    IF jsonb_typeof(p_lines_json) <> 'array' OR jsonb_array_length(p_lines_json) = 0 THEN
        RAISE EXCEPTION 'POS transaction requires at least one line' USING ERRCODE = '22023';
    END IF;

    FOR v_item IN SELECT * FROM jsonb_array_elements(p_lines_json)
    LOOP
        v_dir := (v_item ->> 'direction')::smallint; -- -1 vendita/uscita, +1 reso/rientro
        v_qty := (v_item ->> 'qty')::integer;
        v_unit := (v_item ->> 'unit_price_cents')::bigint;
        v_ldisc := COALESCE((v_item ->> 'discount_cents')::bigint, 0);
        -- Segno contabile interno non fiscale: vendita positiva per incasso, reso negativo
        v_lnet := (-1 * v_dir) * ((v_unit * v_qty) - v_ldisc);
        v_gross := v_gross + ((-1 * v_dir) * (v_unit * v_qty));
        v_disc := v_disc + v_ldisc;
        v_net := v_net + v_lnet;
    END LOOP;

    v_tx_num := 'POS-' || to_char(COALESCE(p_occurred_at, now()), 'YYYYMMDD') || '-' || upper(substring(replace(p_client_tx_uuid::text, '-', '') FROM 1 FOR 6));

    INSERT INTO vesto.pos_transactions (
        tenant_id, location_id, register_id, client_tx_uuid, tx_number, tx_type, status,
        customer_id, origin_tx_id, total_gross_cents, total_discount_cents, total_net_cents,
        payment_method_tag, cashier_user_id, cassa_device_id, occurred_offline, occurred_at
    ) VALUES (
        p_tenant_id, p_location_id, p_register_id, p_client_tx_uuid, v_tx_num, p_tx_type, 'completed',
        p_customer_id, p_origin_tx_id, v_gross, v_disc, v_net,
        COALESCE(NULLIF(trim(p_payment_method_tag), ''), 'card'),
        vesto_auth.current_user_id(), p_cassa_device_id, COALESCE(p_occurred_offline, false),
        COALESCE(p_occurred_at, clock_timestamp())
    )
    RETURNING id INTO v_tx_id;

    FOR v_item IN SELECT * FROM jsonb_array_elements(p_lines_json)
    LOOP
        v_idx := v_idx + 1;
        v_vid := (v_item ->> 'variant_id')::uuid;
        v_dir := (v_item ->> 'direction')::smallint;
        v_qty := (v_item ->> 'qty')::integer;
        v_unit := (v_item ->> 'unit_price_cents')::bigint;
        v_ldisc := COALESCE((v_item ->> 'discount_cents')::bigint, 0);
        v_lnet := (-1 * v_dir) * ((v_unit * v_qty) - v_ldisc);

        INSERT INTO vesto.pos_transaction_lines (
            tenant_id, tx_id, line_no, variant_id, scanned_barcode,
            direction, qty, unit_price_cents, discount_cents, line_net_cents
        ) VALUES (
            p_tenant_id, v_tx_id, v_idx, v_vid, COALESCE(v_item ->> 'scanned_barcode', ''),
            v_dir, v_qty, v_unit, v_ldisc, v_lnet
        );

        v_mov_type := CASE
            WHEN p_tx_type = 'sale' THEN 'pos_sale'::vesto.inventory_movement_type
            WHEN p_tx_type = 'return' THEN 'pos_return'::vesto.inventory_movement_type
            WHEN v_dir = -1 THEN 'pos_exchange_out'::vesto.inventory_movement_type
            ELSE 'pos_exchange_in'::vesto.inventory_movement_type
        END;

        INSERT INTO vesto.inventory_balances (tenant_id, location_id, variant_id, on_hand_qty, reconciliation_alert)
        VALUES (p_tenant_id, p_location_id, v_vid, (v_dir * v_qty), ((v_dir * v_qty) < 0))
        ON CONFLICT (tenant_id, location_id, variant_id)
        DO UPDATE SET
            on_hand_qty = vesto.inventory_balances.on_hand_qty + (v_dir * v_qty),
            reconciliation_alert = ((vesto.inventory_balances.on_hand_qty + (v_dir * v_qty)) < 0),
            updated_at = clock_timestamp()
        RETURNING on_hand_qty INTO v_new_balance;

        IF v_new_balance < 0 THEN
            v_reconcile_alerts := v_reconcile_alerts + 1;
        END IF;

        INSERT INTO vesto.inventory_movements (
            tenant_id, location_id, variant_id, movement_type, qty_delta, balance_after,
            reference_type, reference_id, idempotency_key, actor_user_id, device_id
        ) VALUES (
            p_tenant_id, p_location_id, v_vid, v_mov_type, (v_dir * v_qty), v_new_balance,
            'pos_transaction', v_tx_id,
            format('pos:%s:line:%s', p_client_tx_uuid, v_idx),
            vesto_auth.current_user_id(), p_cassa_device_id
        );

        -- Se la variante e pubblicata su Drestige, accoda automaticamente l'aggiornamento stock
        UPDATE vesto.commerce_publications
           SET sync_status = 'queued',
               updated_at = clock_timestamp()
         WHERE tenant_id = p_tenant_id
           AND variant_id = v_vid
           AND is_published = true;
    END LOOP;

    INSERT INTO vesto.audit_logs (
        tenant_id, actor_user_id, device_id, module, action_code, entity_type, entity_id, after_json
    ) VALUES (
        p_tenant_id, vesto_auth.current_user_id(), p_cassa_device_id, 'pos',
        'POS_' || upper(p_tx_type::text) || '_RECORDED',
        'pos_transaction', v_tx_id::text,
        jsonb_build_object(
            'tx_number', v_tx_num,
            'total_net_cents', v_net,
            'occurred_offline', COALESCE(p_occurred_offline, false),
            'reconciliation_alerts', v_reconcile_alerts
        )
    );

    RETURN jsonb_build_object(
        'tx_id', v_tx_id,
        'tx_number', v_tx_num,
        'total_net_cents', v_net,
        'idempotent_replay', false,
        'reconciliation_alerts', v_reconcile_alerts
    );
END;
$$;

GRANT EXECUTE ON FUNCTION vesto.rpc_complete_tenant_onboarding(uuid, text, text, text, text, text, vesto.tenant_plan, char, bigint, integer, jsonb) TO vesto_app_rls;
GRANT EXECUTE ON FUNCTION vesto.rpc_resolve_barcode(text) TO vesto_app_rls;
GRANT EXECUTE ON FUNCTION vesto.rpc_record_pos_transaction(uuid, uuid, uuid, uuid, uuid, vesto.pos_tx_type, text, boolean, timestamptz, uuid, uuid, jsonb) TO vesto_app_rls;

COMMIT;
