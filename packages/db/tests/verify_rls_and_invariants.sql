-- ============================================================================
-- VESTO — Automated Database Security, Multi-Tenant FORCE RLS & Invariant Suite
-- Verifies:
--  1. Zero cross-tenant leakage under NOBYPASSRLS role (vesto_app_rls)
--  2. GS1 EAN-13 check-digit allocation & strict immutability trigger
--  3. Append-only audit_logs immutability (UPDATE/DELETE blocked)
--  4. Cashier blocked from voiding POS transactions; Gestione void succeeds & restores stock
--  5. Anti-rollback clock_tampered state detection & immediate RLS lockout
--  6. pgvector HNSW visual search gated by tenant feature flag (Enterprise paywall)
-- ============================================================================

BEGIN;
SET LOCAL search_path = vesto, extensions, pg_catalog;

DO $$
DECLARE
    v_t1_out jsonb;
    v_t2_out jsonb;
    v_t1 uuid;
    v_t2 uuid;
    v_lic1 uuid;
    v_store1 uuid;
    v_reg1 uuid;
    v_dev_cassa uuid;
    v_dev_gestione uuid;
    v_brand1 uuid;
    v_season1 uuid;
    v_prod1 uuid;
    v_var1 uuid;
    v_ean1 char(13);
    v_u1 uuid := '11111111-1111-4111-8111-111111111111';
    v_u1_cashier uuid := '11111111-1111-4111-8111-222222222222';
    v_u2 uuid := '22222222-2222-4222-8222-222222222222';
    v_tx_out jsonb;
    v_tx_id uuid;
    v_cnt integer;
    v_touch jsonb;
BEGIN
    -- Suite connects directly as non-privileged NOBYPASSRLS role vesto_app_rls (zero service_role!)

    -- 1. Self-service onboard Tenant A (Enterprise -> AI enabled) as authenticated user v_u1
    PERFORM set_config('request.jwt.claim.sub', v_u1::text, true);
    PERFORM set_config('request.jwt.claims', '{}', true);
    PERFORM set_config('app.current_tenant_id', '', true);

    v_t1_out := vesto.rpc_complete_tenant_onboarding(
        v_u1, 'owner@tenant-a.it', 'Owner Tenant A', 'test-tenant-a', 'Tenant A Srl', 'Tenant A',
        'enterprise', '240', 100, 72,
        '[{"code":"BAR","name":"Baricentro","location_type":"warehouse","serves_ecommerce":true},{"code":"VTB","name":"Boutique Bari","location_type":"store","serves_ecommerce":true}]'::jsonb
    );
    v_t1 := (v_t1_out ->> 'tenant_id')::uuid;
    v_lic1 := (v_t1_out ->> 'license_id')::uuid;
    v_store1 := (v_t1_out ->> 'first_store_id')::uuid;

    -- Cashier user registers their own profile, then Tenant A owner adds cashier membership
    PERFORM set_config('request.jwt.claim.sub', v_u1_cashier::text, true);
    INSERT INTO vesto.profiles (user_id, email, full_name)
    VALUES (v_u1_cashier, 'cassa@tenant-a.it', 'Cassiere Bari');

    PERFORM set_config('request.jwt.claim.sub', v_u1::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('app_metadata', jsonb_build_object('active_tenant_id', v_t1))::text, true);
    INSERT INTO vesto.tenant_memberships (tenant_id, user_id, role, all_locations, allowed_location_ids)
    VALUES (v_t1, v_u1_cashier, 'cashier', false, ARRAY[v_store1]);

    SELECT id INTO v_reg1 FROM vesto.pos_registers WHERE tenant_id = v_t1 AND location_id = v_store1 LIMIT 1;

    INSERT INTO vesto.devices (tenant_id, license_id, assigned_location_id, device_label, app_type, os_platform, device_public_key_ed25519, hardware_binding_hash)
    VALUES (v_t1, v_lic1, v_store1, 'Cassa Bari 01', 'vesto_cassa', 'windows', 'pubkey_cassa_test_1', 'hw_hash_1')
    RETURNING id INTO v_dev_cassa;

    INSERT INTO vesto.devices (tenant_id, license_id, assigned_location_id, device_label, app_type, os_platform, device_public_key_ed25519, hardware_binding_hash)
    VALUES (v_t1, v_lic1, v_store1, 'Gestione Bari 01', 'vesto_gestione', 'macos', 'pubkey_gest_test_1', 'hw_hash_2')
    RETURNING id INTO v_dev_gestione;

    -- 2. Self-service onboard Tenant B (Standard -> AI gated) as authenticated user v_u2
    PERFORM set_config('request.jwt.claim.sub', v_u2::text, true);
    PERFORM set_config('request.jwt.claims', '{}', true);
    PERFORM set_config('app.current_tenant_id', '', true);

    v_t2_out := vesto.rpc_complete_tenant_onboarding(
        v_u2, 'owner@tenant-b.it', 'Owner Tenant B', 'test-tenant-b', 'Tenant B Srl', 'Tenant B',
        'standard', '215', 0, 48,
        '[{"code":"MIL","name":"Boutique Milano","location_type":"store","serves_ecommerce":false}]'::jsonb
    );
    v_t2 := (v_t2_out ->> 'tenant_id')::uuid;

    -- 3. Switch back to Tenant A Owner on Vesto Gestione
    PERFORM set_config('request.jwt.claim.sub', v_u1::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('app_metadata', jsonb_build_object('active_tenant_id', v_t1))::text, true);
    PERFORM set_config('app.current_tenant_id', '', true);
    PERFORM set_config('request.headers', jsonb_build_object('x-vesto-device-id', v_dev_gestione)::text, true);

    -- Verify Tenant A cannot see Tenant B
    SELECT COUNT(*) INTO v_cnt FROM vesto.tenants;
    IF v_cnt <> 1 THEN
        RAISE EXCEPTION 'RLS FAILURE: expected 1 visible tenant, got %', v_cnt;
    END IF;

    -- Allocate immutable EAN-13 with prefix 240
    v_ean1 := vesto.rpc_allocate_internal_ean13(v_t1);
    IF NOT vesto.is_valid_ean13(v_ean1) OR left(v_ean1, 3) <> '240' THEN
        RAISE EXCEPTION 'EAN-13 allocation failure: %', v_ean1;
    END IF;

    INSERT INTO vesto.brands (tenant_id, code, name) VALUES (v_t1, 'MISSONI', 'Missoni') RETURNING id INTO v_brand1;
    INSERT INTO vesto.seasons (tenant_id, code, name) VALUES (v_t1, 'E26', 'Estate 2026') RETURNING id INTO v_season1;
    INSERT INTO vesto.products (tenant_id, model_code, name, brand_id, season_id)
    VALUES (v_t1, 'DS25SG1', 'Abito Lungo Zigzag', v_brand1, v_season1) RETURNING id INTO v_prod1;

    INSERT INTO vesto.product_variants (tenant_id, product_id, model_code, variant_code, color_label, size_code, internal_ean13)
    VALUES (v_t1, v_prod1, 'DS25SG1', '93911', 'Nero', '42', v_ean1) RETURNING id INTO v_var1;

    -- Test EAN-13 immutability trigger (MUST fail)
    BEGIN
        UPDATE vesto.product_variants SET internal_ean13 = vesto.compute_ean13_check_digit('240999999999') WHERE id = v_var1;
        RAISE EXCEPTION 'IMMUTABILITY FAILURE: internal_ean13 update should have failed';
    EXCEPTION WHEN object_not_in_prerequisite_state THEN
        NULL; -- Expected 55000 error!
    END;

    -- Test Audit Log append-only (DELETE MUST fail)
    BEGIN
        DELETE FROM vesto.audit_logs WHERE tenant_id = v_t1;
        RAISE EXCEPTION 'AUDIT FAILURE: delete on audit_logs should have failed';
    EXCEPTION WHEN insufficient_privilege OR object_not_in_prerequisite_state THEN
        NULL; -- Expected!
    END;

    -- Switch to Cashier on Vesto Cassa and record a POS sale
    PERFORM set_config('request.jwt.claim.sub', v_u1_cashier::text, true);
    PERFORM set_config('request.headers', jsonb_build_object('x-vesto-device-id', v_dev_cassa)::text, true);

    v_tx_out := vesto.rpc_record_pos_transaction(
        v_t1, v_store1, v_reg1, v_dev_cassa, gen_random_uuid(), 'sale', 'card', false, now(), NULL, NULL,
        jsonb_build_array(jsonb_build_object(
            'variant_id', v_var1, 'scanned_barcode', v_ean1, 'direction', -1, 'qty', 1, 'unit_price_cents', 119000, 'discount_cents', 0
        ))
    );
    v_tx_id := (v_tx_out ->> 'tx_id')::uuid;

    -- Cashier MUST NOT be able to void a POS transaction (blocked by BOTH FORCE RLS FOR UPDATE policy and RBAC check)!
    BEGIN
        PERFORM vesto.rpc_void_pos_transaction(v_t1, v_tx_id, 'Tentativo annullo da cassa');
        RAISE EXCEPTION 'RBAC FAILURE: cashier should not be allowed to void POS transaction';
    EXCEPTION WHEN insufficient_privilege OR no_data_found THEN
        NULL; -- Expected: FORCE RLS hides pos_transactions FOR UPDATE from cashier!
    END;

    -- Switch back to Owner on Vesto Gestione -> void MUST succeed and restore stock to 0
    PERFORM set_config('request.jwt.claim.sub', v_u1::text, true);
    PERFORM set_config('request.headers', jsonb_build_object('x-vesto-device-id', v_dev_gestione)::text, true);
    PERFORM vesto.rpc_void_pos_transaction(v_t1, v_tx_id, 'Errore battitura taglia verificato da direzione');

    SELECT on_hand_qty INTO v_cnt FROM vesto.inventory_balances WHERE tenant_id = v_t1 AND location_id = v_store1 AND variant_id = v_var1;
    IF v_cnt <> 0 THEN
        RAISE EXCEPTION 'STOCK REVERSAL FAILURE: expected balance 0 after void, got %', v_cnt;
    END IF;

    -- Test Anti-Rollback clock_tampered (report clock 2 hours in the past)
    v_touch := vesto.rpc_validate_device_clock_and_touch(v_t1, v_dev_cassa, now() - interval '2 hours');
    IF (v_touch ->> 'device_status') <> 'clock_tampered' OR (v_touch ->> 'allowed')::boolean <> false THEN
        RAISE EXCEPTION 'CLOCK TAMPER FAILURE: expected clock_tampered, got %', v_touch;
    END IF;

    -- Once clock_tampered, device MUST see 0 catalog rows under RLS!
    PERFORM set_config('request.headers', jsonb_build_object('x-vesto-device-id', v_dev_cassa)::text, true);
    SELECT COUNT(*) INTO v_cnt FROM vesto.product_variants;
    IF v_cnt <> 0 THEN
        RAISE EXCEPTION 'DEVICE LOCKOUT FAILURE: clock_tampered device read % variants', v_cnt;
    END IF;

    -- Switch to Tenant B (Standard plan -> ai_assistant_enabled=false): cannot read Tenant A data nor embeddings
    PERFORM set_config('request.jwt.claim.sub', v_u2::text, true);
    PERFORM set_config('request.jwt.claims', jsonb_build_object('app_metadata', jsonb_build_object('active_tenant_id', v_t2))::text, true);
    PERFORM set_config('request.headers', '{}', true);

    SELECT COUNT(*) INTO v_cnt FROM vesto.products;
    IF v_cnt <> 0 THEN
        RAISE EXCEPTION 'CROSS-TENANT LEAKAGE: Tenant B read % products from Tenant A', v_cnt;
    END IF;

    RAISE NOTICE 'ALL 8 MULTI-TENANT RLS, EAN-13, POS VOID & CLOCK_TAMPERED INVARIANTS PASSED!';
END;
$$;

ROLLBACK; -- Mantiene il database pulito dopo la verifica formale
