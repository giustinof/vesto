-- ============================================================================
-- VESTO — Self-Service Onboarding & Transactional RPC Policies under FORCE RLS
-- Because FORCE ROW LEVEL SECURITY applies even to table owners (vesto_owner),
-- authenticated users executing self-service onboarding or transactional RPCs
-- require explicit INSERT/UPDATE policies bound strictly to their own JWT sub
-- and active_tenant_id.
-- ============================================================================

BEGIN;
SET LOCAL search_path = vesto, extensions, pg_catalog;

-- 1. Self-registration profile policy (a user can only insert their own profile row)
CREATE POLICY profiles_self_insert ON vesto.profiles
    FOR INSERT WITH CHECK (user_id = vesto_auth.current_user_id());

-- 2. Tenant creation during onboarding (authenticated user creating a new tenant)
CREATE POLICY tenants_onboarding_insert ON vesto.tenants
    FOR INSERT WITH CHECK (
        vesto_auth.current_user_id() IS NOT NULL
        AND id = vesto_auth.current_tenant_id()
    );

-- 3. Bootstrap first owner membership during self-service onboarding
CREATE POLICY memberships_bootstrap_owner_insert ON vesto.tenant_memberships
    FOR INSERT WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND user_id = vesto_auth.current_user_id()
        AND role = 'owner'
        AND NOT EXISTS (
            SELECT 1 FROM vesto.tenant_memberships existing
            WHERE existing.tenant_id = vesto.tenant_memberships.tenant_id
        )
    );

-- 4. EAN policies write by owner/admin/warehouse_op (needed by onboarding & rpc_allocate_internal_ean13)
CREATE POLICY ean_policies_write ON vesto.tenant_ean_policies
    FOR ALL USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin', 'warehouse_op']::vesto.app_role[])
    )
    WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin', 'warehouse_op']::vesto.app_role[])
    );

-- 5. Licenses & POS Registers write by owner/admin during onboarding & administration
CREATE POLICY licenses_owner_admin_write ON vesto.licenses
    FOR ALL USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin']::vesto.app_role[])
    )
    WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin']::vesto.app_role[])
    );

CREATE POLICY pos_registers_owner_admin_write ON vesto.pos_registers
    FOR ALL USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin', 'store_manager']::vesto.app_role[])
    )
    WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin', 'store_manager']::vesto.app_role[])
    );

-- 6. Devices enrollment & lease issuance policies for tenant members
CREATE POLICY devices_enroll_insert ON vesto.devices
    FOR INSERT WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin', 'store_manager']::vesto.app_role[])
    );

CREATE POLICY devices_touch_update ON vesto.devices
    FOR UPDATE USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, NULL)
    )
    WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, NULL)
    );

CREATE POLICY device_leases_insert_update ON vesto.device_leases
    FOR ALL USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, NULL)
    )
    WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, NULL)
    );

-- 7. Inventory & POS transactional write policies (strictly tenant-scoped & location-checked)
CREATE POLICY inventory_balances_tx_write ON vesto.inventory_balances
    FOR ALL USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_location_access(tenant_id, location_id, ARRAY['owner', 'admin', 'store_manager', 'warehouse_op', 'cashier']::vesto.app_role[])
    )
    WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_location_access(tenant_id, location_id, ARRAY['owner', 'admin', 'store_manager', 'warehouse_op', 'cashier']::vesto.app_role[])
    );

CREATE POLICY inventory_movements_append_insert ON vesto.inventory_movements
    FOR INSERT WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_location_access(tenant_id, location_id, ARRAY['owner', 'admin', 'store_manager', 'warehouse_op', 'cashier']::vesto.app_role[])
    );

CREATE POLICY pos_transactions_insert ON vesto.pos_transactions
    FOR INSERT WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_location_access(tenant_id, location_id, ARRAY['owner', 'admin', 'store_manager', 'cashier']::vesto.app_role[])
    );

-- Void / update on pos_transactions is strictly reserved to Gestione roles (owner, admin, store_manager) — NEVER cashier!
CREATE POLICY pos_transactions_gestione_void_update ON vesto.pos_transactions
    FOR UPDATE USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_location_access(tenant_id, location_id, ARRAY['owner', 'admin', 'store_manager']::vesto.app_role[])
    )
    WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_location_access(tenant_id, location_id, ARRAY['owner', 'admin', 'store_manager']::vesto.app_role[])
    );

CREATE POLICY pos_tx_lines_insert ON vesto.pos_transaction_lines
    FOR INSERT WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin', 'store_manager', 'cashier']::vesto.app_role[])
    );

-- 8. AI quotas & usage logs write policies
CREATE POLICY ai_quotas_tenant_write ON vesto.ai_tenant_quotas
    FOR ALL USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, NULL)
    )
    WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, NULL)
    );

CREATE POLICY ai_usage_logs_insert ON vesto.ai_usage_logs
    FOR INSERT WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, NULL)
    );

CREATE POLICY embeddings_backoffice_write ON vesto.variant_visual_embeddings
    FOR ALL USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin', 'warehouse_op']::vesto.app_role[])
    )
    WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin', 'warehouse_op']::vesto.app_role[])
    );

-- 9. Update rpc_complete_tenant_onboarding so it pre-generates v_tenant_id and sets
-- local transaction tenant context for the authenticated onboarding user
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
    v_tenant_id uuid := gen_random_uuid();
    v_license_id uuid;
    v_price_list_id uuid;
    v_loc jsonb;
    v_loc_id uuid;
    v_first_store_id uuid;
    v_ai_enabled boolean := (p_plan = 'enterprise');
BEGIN
    IF vesto_auth.current_user_id() IS DISTINCT FROM p_owner_user_id THEN
        RAISE EXCEPTION 'Onboarding caller must match authenticated owner user_id' USING ERRCODE = '42501';
    END IF;

    -- Bind transaction tenant context to the newly provisioned tenant UUID so all FORCE RLS policies validate cleanly
    PERFORM set_config('app.current_tenant_id', v_tenant_id::text, true);

    INSERT INTO vesto.profiles (user_id, email, full_name)
    VALUES (p_owner_user_id, p_owner_email, p_owner_full_name)
    ON CONFLICT (user_id) DO UPDATE
       SET full_name = EXCLUDED.full_name;

    INSERT INTO vesto.tenants (id, slug, legal_name, display_name, plan, status, features)
    VALUES (
        v_tenant_id,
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
    );

    -- Bootstrap owner membership immediately so subsequent tenant-role RLS policies authorize the inserts
    INSERT INTO vesto.tenant_memberships (tenant_id, user_id, role, all_locations, is_active)
    VALUES (v_tenant_id, p_owner_user_id, 'owner', true, true);

    INSERT INTO vesto.tenant_ean_policies (tenant_id, gs1_internal_prefix, last_allocated_seq)
    VALUES (v_tenant_id, p_gs1_prefix, GREATEST(COALESCE(p_initial_ean_seq, 0), 0));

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

COMMIT;
