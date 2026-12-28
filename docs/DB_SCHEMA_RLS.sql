-- ============================================================================
-- VESTO — PostgreSQL / Supabase Complete Database Schema, FORCE RLS & RPCs
-- Fase 0 Specification (docs/DB_SCHEMA_RLS.sql)
--
-- Garantisce:
-- 1. Isolamento Multi-Tenant rigoroso (tenant_id + FK composite + FORCE RLS)
-- 2. Nessuna service_role key sui client (Web, Tauri Desktop, Capacitor Mobile)
-- 3. EAN-13 interni validati matematicamente (GS1 mod-10) e IMMUTABILI
-- 4. Licensing per dispositivo (Ed25519 lease, grace period, clock_tampered)
-- 5. Heartbeat diagnostico, support bundle sanitizzati e supporto remoto opt-in
-- 6. Audit log rigorosamente append-only (nessun UPDATE / DELETE applicativo)
-- 7. Ricerca visiva AI (pgvector HNSW) + rate limit mensile + feature flag
-- 8. Staging & Quarantena per cutover una tantum dei 5 XML Atelier
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 0. EXTENSIONS & DEDICATED HELPER SCHEMA
-- ----------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE SCHEMA IF NOT EXISTS vesto;
CREATE SCHEMA IF NOT EXISTS vesto_auth;

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA extensions;   -- pgvector per visual search AI Assistant
CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA extensions;

SET LOCAL search_path = vesto, extensions, pg_catalog;

-- ----------------------------------------------------------------------------
-- 1. ENUMERATED TYPES
-- ----------------------------------------------------------------------------
CREATE TYPE vesto.tenant_plan AS ENUM ('standard', 'pro', 'enterprise');
CREATE TYPE vesto.tenant_status AS ENUM ('onboarding', 'active', 'suspended', 'archived');
CREATE TYPE vesto.location_type AS ENUM ('store', 'warehouse');

CREATE TYPE vesto.app_role AS ENUM (
    'owner',
    'admin',
    'store_manager',
    'warehouse_op',
    'cashier',
    'mobile_op'
);

CREATE TYPE vesto.client_app_type AS ENUM (
    'vesto_cassa',
    'vesto_gestione',
    'vesto_palmare',
    'vesto_web'
);

CREATE TYPE vesto.license_status AS ENUM ('active', 'suspended', 'expired', 'revoked');
CREATE TYPE vesto.device_status AS ENUM ('active', 'revoked', 'clock_tampered', 'suspended');

CREATE TYPE vesto.support_session_scope AS ENUM ('read_only_diagnostics', 'assisted_config');
CREATE TYPE vesto.support_session_status AS ENUM ('pending', 'active', 'expired', 'revoked', 'completed');

CREATE TYPE vesto.barcode_type AS ENUM ('EAN13', 'EAN8', 'UPCA', 'CODE128', 'SUPPLIER_CUSTOM');
CREATE TYPE vesto.nas_sync_status AS ENUM ('not_applicable', 'pending', 'synced', 'failed');

CREATE TYPE vesto.inventory_movement_type AS ENUM (
    'atelier_cutover',
    'initial_import',
    'purchase_receipt',
    'transfer_out',
    'transfer_in',
    'pos_sale',
    'pos_return',
    'pos_exchange_out',
    'pos_exchange_in',
    'pos_void_reversal',
    'manual_adjustment'
);

CREATE TYPE vesto.pos_tx_type AS ENUM ('sale', 'return', 'exchange');
CREATE TYPE vesto.pos_tx_status AS ENUM ('completed', 'voided');

CREATE TYPE vesto.commerce_sync_status AS ENUM (
    'draft',
    'queued',
    'synced',
    'failed',
    'revoking',
    'revoked'
);

CREATE TYPE vesto.atelier_file_type AS ENUM (
    'Clienti.xml',
    'Disponibilita.xml',
    'Listini.xml',
    'Prodotti.xml',
    'Riferimenti.xml'
);

CREATE TYPE vesto.atelier_record_status AS ENUM ('valid', 'deduplicated', 'quarantined', 'imported');

-- ----------------------------------------------------------------------------
-- 2. UTILITY FUNCTIONS: TIMESTAMPS & GS1 EAN-13 CHECK DIGIT
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION vesto.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    NEW.updated_at := clock_timestamp();
    RETURN NEW;
END;
$$;

-- Calcola la 13a cifra di controllo EAN-13 a partire da un payload numerico di 12 cifre
CREATE OR REPLACE FUNCTION vesto.compute_ean13_check_digit(p_payload12 text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
STRICT
AS $$
DECLARE
    v_sum integer := 0;
    v_digit integer;
    v_check integer;
    i integer;
BEGIN
    IF p_payload12 !~ '^[0-9]{12}$' THEN
        RAISE EXCEPTION 'EAN-13 payload must be exactly 12 digits, got: %', p_payload12
            USING ERRCODE = '22023';
    END IF;

    FOR i IN 1..12 LOOP
        v_digit := substring(p_payload12 FROM i FOR 1)::integer;
        IF (i % 2) = 0 THEN
            v_sum := v_sum + (v_digit * 3);
        ELSE
            v_sum := v_sum + v_digit;
        END IF;
    END LOOP;

    v_check := (10 - (v_sum % 10)) % 10;
    RETURN p_payload12 || v_check::text;
END;
$$;

-- Verifica validita formale e matematica di un codice EAN-13 completo
CREATE OR REPLACE FUNCTION vesto.is_valid_ean13(p_ean text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
STRICT
AS $$
BEGIN
    IF p_ean !~ '^[0-9]{13}$' THEN
        RETURN false;
    END IF;
    RETURN vesto.compute_ean13_check_digit(substring(p_ean FROM 1 FOR 12)) = p_ean;
END;
$$;

-- ----------------------------------------------------------------------------
-- 3. CORE TENANCY, ONBOARDING & AUTH-RBAC TABLES
-- ----------------------------------------------------------------------------
CREATE TABLE vesto.tenants (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    slug citext NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$'),
    legal_name text NOT NULL,
    display_name text NOT NULL,
    plan vesto.tenant_plan NOT NULL DEFAULT 'standard',
    status vesto.tenant_status NOT NULL DEFAULT 'onboarding',
    timezone text NOT NULL DEFAULT 'Europe/Rome',
    currency_code char(3) NOT NULL DEFAULT 'EUR',
    -- Feature flags espliciti: ai_assistant_enabled true di default per Vittogroup,
    -- gated su piano Enterprise per tenant esterni
    features jsonb NOT NULL DEFAULT jsonb_build_object(
        'ai_assistant_enabled', false,
        'drestige_sync_enabled', false,
        'nas_archival_enabled', false,
        'atelier_cutover_enabled', false
    ),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER trg_tenants_updated_at
BEFORE UPDATE ON vesto.tenants
FOR EACH ROW EXECUTE FUNCTION vesto.set_updated_at();

CREATE TABLE vesto.locations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    code citext NOT NULL,
    name text NOT NULL,
    location_type vesto.location_type NOT NULL,
    address_json jsonb NOT NULL DEFAULT '{}'::jsonb,
    serves_ecommerce boolean NOT NULL DEFAULT false,
    is_active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, code)
);

CREATE TRIGGER trg_locations_updated_at
BEFORE UPDATE ON vesto.locations
FOR EACH ROW EXECUTE FUNCTION vesto.set_updated_at();

CREATE TABLE vesto.tenant_ean_policies (
    tenant_id uuid PRIMARY KEY REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    -- Prefisso GS1 in-store (200-299) per circolazione interna garantita senza conflitti globali
    gs1_internal_prefix char(3) NOT NULL DEFAULT '200' CHECK (gs1_internal_prefix ~ '^2[0-9]{2}$'),
    last_allocated_seq bigint NOT NULL DEFAULT 0 CHECK (last_allocated_seq >= 0 AND last_allocated_seq <= 999999999),
    allow_supplier_barcode_aliases boolean NOT NULL DEFAULT true,
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE vesto.profiles (
    user_id uuid PRIMARY KEY, -- 1:1 con auth.users(id) su Supabase
    email citext NOT NULL UNIQUE,
    full_name text NOT NULL,
    is_platform_support_agent boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE vesto.tenant_memberships (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    user_id uuid NOT NULL REFERENCES vesto.profiles(user_id) ON DELETE RESTRICT,
    role vesto.app_role NOT NULL,
    all_locations boolean NOT NULL DEFAULT false,
    allowed_location_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
    is_active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, user_id)
);

CREATE TABLE vesto.onboarding_progress (
    tenant_id uuid PRIMARY KEY REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    current_step smallint NOT NULL DEFAULT 1 CHECK (current_step BETWEEN 1 AND 7),
    completed_steps smallint[] NOT NULL DEFAULT '{}'::smallint[],
    wizard_payload_json jsonb NOT NULL DEFAULT '{}'::jsonb,
    completed_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- ----------------------------------------------------------------------------
-- 4. LICENSING, DEVICE BINDING (Ed25519) & REMOTE SUPPORT TABLES
-- ----------------------------------------------------------------------------
CREATE TABLE vesto.licenses (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    license_code text NOT NULL UNIQUE,
    plan vesto.tenant_plan NOT NULL,
    max_devices integer NOT NULL CHECK (max_devices > 0),
    allowed_apps vesto.client_app_type[] NOT NULL DEFAULT ARRAY['vesto_cassa', 'vesto_gestione', 'vesto_palmare']::vesto.client_app_type[],
    -- Finestra offline configurabile (es. 48-72 ore)
    offline_grace_hours integer NOT NULL DEFAULT 72 CHECK (offline_grace_hours BETWEEN 1 AND 168),
    max_clock_rollback_tolerance_sec integer NOT NULL DEFAULT 300 CHECK (max_clock_rollback_tolerance_sec BETWEEN 30 AND 900),
    status vesto.license_status NOT NULL DEFAULT 'active',
    valid_until timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id)
);

CREATE TABLE vesto.devices (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- device_id univoco
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    license_id uuid NOT NULL,
    assigned_location_id uuid,
    device_label text NOT NULL,
    app_type vesto.client_app_type NOT NULL,
    os_platform text NOT NULL, -- windows, macos, linux, ios, android
    os_version text,
    -- Chiave pubblica asimmetrica generata sul device (privata nel Keychain/Keystore/Secure Enclave)
    device_public_key_ed25519 text NOT NULL,
    hardware_binding_hash text NOT NULL,
    status vesto.device_status NOT NULL DEFAULT 'active',
    last_seen_server_time timestamptz NOT NULL DEFAULT now(),
    last_client_reported_time timestamptz,
    clock_tampered_detected_at timestamptz,
    revoked_at timestamptz,
    revoked_by_user_id uuid REFERENCES vesto.profiles(user_id),
    revoked_reason text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, device_public_key_ed25519),
    FOREIGN KEY (tenant_id, license_id) REFERENCES vesto.licenses(tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, assigned_location_id) REFERENCES vesto.locations(tenant_id, id) ON DELETE SET NULL
);

CREATE TRIGGER trg_devices_updated_at
BEFORE UPDATE ON vesto.devices
FOR EACH ROW EXECUTE FUNCTION vesto.set_updated_at();

CREATE TABLE vesto.device_leases (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    device_id uuid NOT NULL,
    license_id uuid NOT NULL,
    lease_nonce text NOT NULL,
    issued_server_time timestamptz NOT NULL DEFAULT now(),
    -- Scadenza mobile rinnovata ad ogni interazione online (MAI cron fisso a mezzanotte)
    online_renew_after timestamptz NOT NULL,
    offline_grace_until timestamptz NOT NULL,
    last_seen_server_time timestamptz NOT NULL,
    canonical_payload_json jsonb NOT NULL,
    server_signature_ed25519 text NOT NULL,
    is_revoked boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, device_id) REFERENCES vesto.devices(tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, license_id) REFERENCES vesto.licenses(tenant_id, id) ON DELETE CASCADE,
    CHECK (offline_grace_until > issued_server_time)
);

CREATE INDEX idx_device_leases_active ON vesto.device_leases (tenant_id, device_id, issued_server_time DESC);

CREATE TABLE vesto.device_heartbeats (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    device_id uuid NOT NULL,
    app_version text NOT NULL,
    build_commit text NOT NULL,
    network_online boolean NOT NULL,
    sync_state text NOT NULL, -- synced, syncing, degraded, offline_queued
    sqlite_outbox_pending_count integer NOT NULL DEFAULT 0 CHECK (sqlite_outbox_pending_count >= 0),
    sqlite_oldest_pending_at timestamptz,
    scanner_status text NOT NULL DEFAULT 'unknown', -- connected, disconnected, paired_mobile, error
    printer_status text NOT NULL DEFAULT 'unknown', -- ready, paper_out, offline, not_configured, error
    client_clock_utc timestamptz NOT NULL,
    server_received_at timestamptz NOT NULL DEFAULT now(),
    clock_skew_ms bigint NOT NULL DEFAULT 0,
    telemetry_meta_json jsonb NOT NULL DEFAULT '{}'::jsonb,
    FOREIGN KEY (tenant_id, device_id) REFERENCES vesto.devices(tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_heartbeats_device_time ON vesto.device_heartbeats (tenant_id, device_id, server_received_at DESC);

CREATE TABLE vesto.diagnostic_bundles (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    device_id uuid NOT NULL,
    created_by_user_id uuid NOT NULL REFERENCES vesto.profiles(user_id),
    storage_path text NOT NULL,
    sha256_checksum char(64) NOT NULL,
    byte_size bigint NOT NULL CHECK (byte_size > 0),
    -- Attesta quali filtri di redazione segreti/token/PII sono stati applicati
    redaction_report_json jsonb NOT NULL,
    expires_at timestamptz NOT NULL DEFAULT (now() + interval '7 days'),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, device_id) REFERENCES vesto.devices(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE vesto.remote_support_sessions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    location_id uuid,
    device_id uuid,
    requested_by_user_id uuid NOT NULL REFERENCES vesto.profiles(user_id),
    -- Solo hash SHA-256 del codice OTP monouso generato dal negozio; mai salvato in chiaro
    otp_code_sha256 char(64) NOT NULL,
    scope vesto.support_session_scope NOT NULL DEFAULT 'read_only_diagnostics',
    status vesto.support_session_status NOT NULL DEFAULT 'pending',
    support_agent_user_id uuid REFERENCES vesto.profiles(user_id),
    created_at timestamptz NOT NULL DEFAULT now(),
    activated_at timestamptz,
    -- Finestra rigorosamente breve: 15-30 minuti massimo dalla creazione
    expires_at timestamptz NOT NULL,
    ended_at timestamptz,
    termination_reason text,
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, location_id) REFERENCES vesto.locations(tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, device_id) REFERENCES vesto.devices(tenant_id, id) ON DELETE SET NULL,
    CHECK (
        expires_at >= created_at + interval '5 minutes'
        AND expires_at <= created_at + interval '30 minutes'
    )
);

CREATE INDEX idx_remote_support_active ON vesto.remote_support_sessions (tenant_id, status, expires_at);

-- ----------------------------------------------------------------------------
-- 5. IMMUTABLE APPEND-ONLY AUDIT LOG
-- ----------------------------------------------------------------------------
CREATE TABLE vesto.audit_logs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    actor_user_id uuid REFERENCES vesto.profiles(user_id) ON DELETE RESTRICT,
    device_id uuid,
    module text NOT NULL,
    action_code text NOT NULL,
    entity_type text NOT NULL,
    entity_id text NOT NULL,
    before_json jsonb,
    after_json jsonb,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (tenant_id, device_id) REFERENCES vesto.devices(tenant_id, id) ON DELETE RESTRICT
);

CREATE INDEX idx_audit_logs_tenant_created ON vesto.audit_logs (tenant_id, created_at DESC);
CREATE INDEX idx_audit_logs_entity ON vesto.audit_logs (tenant_id, entity_type, entity_id, created_at DESC);

CREATE OR REPLACE FUNCTION vesto.prevent_audit_log_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'audit_logs is strictly append-only: % operations are forbidden', TG_OP
        USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER trg_audit_logs_immutable
BEFORE UPDATE OR DELETE OR TRUNCATE ON vesto.audit_logs
FOR EACH STATEMENT EXECUTE FUNCTION vesto.prevent_audit_log_mutation();

-- ----------------------------------------------------------------------------
-- 6. RLS CONTEXT HELPER FUNCTIONS (app_auth)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION vesto_auth.current_user_id()
RETURNS uuid
LANGUAGE sql
STABLE
AS $$
    SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;

CREATE OR REPLACE FUNCTION vesto_auth.current_tenant_id()
RETURNS uuid
LANGUAGE sql
STABLE
AS $$
    SELECT COALESCE(
        NULLIF((current_setting('request.jwt.claims', true)::jsonb -> 'app_metadata' ->> 'active_tenant_id'), '')::uuid,
        NULLIF(current_setting('app.current_tenant_id', true), '')::uuid
    );
$$;

CREATE OR REPLACE FUNCTION vesto_auth.current_device_id()
RETURNS uuid
LANGUAGE sql
STABLE
AS $$
    SELECT NULLIF(current_setting('request.headers', true)::jsonb ->> 'x-vesto-device-id', '')::uuid;
$$;

CREATE OR REPLACE FUNCTION vesto_auth.has_tenant_role(
    p_tenant_id uuid,
    p_allowed_roles vesto.app_role[] DEFAULT NULL
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = vesto, extensions, pg_temp
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM vesto.tenant_memberships tm
        WHERE tm.tenant_id = p_tenant_id
          AND tm.user_id = vesto_auth.current_user_id()
          AND tm.is_active = true
          AND (p_allowed_roles IS NULL OR tm.role = ANY(p_allowed_roles))
    );
$$;

CREATE OR REPLACE FUNCTION vesto_auth.has_location_access(
    p_tenant_id uuid,
    p_location_id uuid,
    p_allowed_roles vesto.app_role[] DEFAULT NULL
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = vesto, extensions, pg_temp
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM vesto.tenant_memberships tm
        WHERE tm.tenant_id = p_tenant_id
          AND tm.user_id = vesto_auth.current_user_id()
          AND tm.is_active = true
          AND (p_allowed_roles IS NULL OR tm.role = ANY(p_allowed_roles))
          AND (tm.all_locations = true OR p_location_id = ANY(tm.allowed_location_ids))
    );
$$;

-- Verifica accesso temporaneo opt-in per operatore di supporto piattaforma
CREATE OR REPLACE FUNCTION vesto_auth.has_active_support_session(p_tenant_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = vesto, extensions, pg_temp
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM vesto.remote_support_sessions rss
        JOIN vesto.profiles pr ON pr.user_id = vesto_auth.current_user_id()
        WHERE rss.tenant_id = p_tenant_id
          AND rss.support_agent_user_id = vesto_auth.current_user_id()
          AND pr.is_platform_support_agent = true
          AND rss.status = 'active'
          AND now() < rss.expires_at
    );
$$;

-- Verifica che il device chiamante (se presente) non sia revocato ne clock_tampered
CREATE OR REPLACE FUNCTION vesto_auth.is_calling_device_healthy(p_tenant_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = vesto, extensions, pg_temp
AS $$
    SELECT CASE
        WHEN vesto_auth.current_device_id() IS NULL THEN true
        ELSE EXISTS (
            SELECT 1
            FROM vesto.devices d
            JOIN vesto.licenses l ON l.tenant_id = d.tenant_id AND l.id = d.license_id
            WHERE d.tenant_id = p_tenant_id
              AND d.id = vesto_auth.current_device_id()
              AND d.status = 'active'
              AND l.status = 'active'
              AND (l.valid_until IS NULL OR l.valid_until > now())
        )
    END;
$$;

-- ----------------------------------------------------------------------------
-- 7. CATALOG, VARIANTS, IMMUTABLE EAN-13 & MEDIA ASSETS
-- ----------------------------------------------------------------------------
CREATE TABLE vesto.brands (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    code citext NOT NULL,
    name text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, code)
);

CREATE TABLE vesto.seasons (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    code citext NOT NULL, -- es. A26, P26, CONT
    name text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, code)
);

CREATE TABLE vesto.categories (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    parent_id uuid,
    code citext NOT NULL,
    name text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, code),
    FOREIGN KEY (tenant_id, parent_id) REFERENCES vesto.categories(tenant_id, id) ON DELETE SET NULL
);

CREATE TABLE vesto.products (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    model_code citext NOT NULL,
    name text NOT NULL,
    description text,
    brand_id uuid NOT NULL,
    season_id uuid NOT NULL,
    category_id uuid,
    sector text,
    composition text,
    made_in_country text,
    is_archived boolean NOT NULL DEFAULT false,
    legacy_atelier_ref text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    -- Validato su Prodotti.xml Vittogroup (145 omonimie di CODICE_MODELLO tra brand/stagioni diversi):
    -- l'identita di modello e qualificata da brand + stagione
    UNIQUE (tenant_id, brand_id, season_id, model_code),
    FOREIGN KEY (tenant_id, brand_id) REFERENCES vesto.brands(tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, season_id) REFERENCES vesto.seasons(tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, category_id) REFERENCES vesto.categories(tenant_id, id) ON DELETE SET NULL
);

CREATE TRIGGER trg_products_updated_at
BEFORE UPDATE ON vesto.products
FOR EACH ROW EXECUTE FUNCTION vesto.set_updated_at();

-- Tabella Varianti: chiave logica univoca su (tenant_id, product_id, variant_code, size_code)
-- [modello qualificato + variante + taglia] e EAN-13 interno IMMUTABILE con check digit valido.
CREATE TABLE vesto.product_variants (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    product_id uuid NOT NULL,
    model_code citext NOT NULL,
    variant_code citext NOT NULL, -- codice colore / variante
    color_label text,
    size_code citext NOT NULL,    -- taglia
    internal_ean13 char(13) NOT NULL CHECK (vesto.is_valid_ean13(internal_ean13)),
    cost_price_cents bigint CHECK (cost_price_cents IS NULL OR cost_price_cents >= 0),
    is_active boolean NOT NULL DEFAULT true,
    legacy_atelier_article_id text,
    legacy_mm_id_taglie_righe text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    -- Chiave logica canonica richiesta: modello (product_id) + variante + taglia
    UNIQUE (tenant_id, product_id, variant_code, size_code),
    -- Univocita assoluta dell'EAN-13 interno nel tenant
    UNIQUE (tenant_id, internal_ean13),
    FOREIGN KEY (tenant_id, product_id) REFERENCES vesto.products(tenant_id, id) ON DELETE RESTRICT
);

CREATE TRIGGER trg_product_variants_updated_at
BEFORE UPDATE ON vesto.product_variants
FOR EACH ROW EXECUTE FUNCTION vesto.set_updated_at();

-- Trigger di immutabilita assoluta per internal_ean13
CREATE OR REPLACE FUNCTION vesto.enforce_immutable_internal_ean13()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF OLD.internal_ean13 IS DISTINCT FROM NEW.internal_ean13 THEN
        RAISE EXCEPTION 'internal_ean13 is immutable once persisted (old=%, new=%)',
            OLD.internal_ean13, NEW.internal_ean13
            USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_prevent_internal_ean_mutation
BEFORE UPDATE ON vesto.product_variants
FOR EACH ROW EXECUTE FUNCTION vesto.enforce_immutable_internal_ean13();

-- Alias barcode esterni / fornitore associati alla medesima variante
CREATE TABLE vesto.variant_barcodes (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    variant_id uuid NOT NULL,
    barcode_value citext NOT NULL CHECK (length(trim(barcode_value)) >= 4),
    barcode_format vesto.barcode_type NOT NULL DEFAULT 'EAN13',
    source_label text NOT NULL DEFAULT 'supplier',
    is_primary_external boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, barcode_value),
    FOREIGN KEY (tenant_id, variant_id) REFERENCES vesto.product_variants(tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_variant_barcodes_lookup ON vesto.variant_barcodes (tenant_id, barcode_value);

CREATE TABLE vesto.price_lists (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    code citext NOT NULL,
    name text NOT NULL,
    currency_code char(3) NOT NULL DEFAULT 'EUR',
    is_default_retail boolean NOT NULL DEFAULT false,
    is_default_ecommerce boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, code)
);

CREATE TABLE vesto.variant_prices (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    price_list_id uuid NOT NULL,
    variant_id uuid NOT NULL,
    list_price_cents bigint NOT NULL CHECK (list_price_cents >= 0),
    sale_price_cents bigint CHECK (sale_price_cents IS NULL OR (sale_price_cents >= 0 AND sale_price_cents <= list_price_cents)),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, price_list_id, variant_id),
    FOREIGN KEY (tenant_id, price_list_id) REFERENCES vesto.price_lists(tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, variant_id) REFERENCES vesto.product_variants(tenant_id, id) ON DELETE CASCADE
);

-- Media Cloud + Stato replica asincrona non-bloccante verso NAS Vittogroup
CREATE TABLE vesto.media_assets (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    product_id uuid NOT NULL,
    variant_id uuid,
    cloud_storage_key text NOT NULL,
    cdn_public_url text NOT NULL,
    mime_type text NOT NULL,
    byte_size bigint NOT NULL CHECK (byte_size > 0),
    sha256_checksum char(64) NOT NULL,
    sort_order smallint NOT NULL DEFAULT 0,
    is_primary boolean NOT NULL DEFAULT false,
    -- Replica asincrona verso NAS: MAI letta da Cassa/Gestione/Palmare
    nas_archive_status vesto.nas_sync_status NOT NULL DEFAULT 'not_applicable',
    nas_archive_path text,
    nas_synced_at timestamptz,
    nas_last_error text,
    legacy_rf_record_id text,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, product_id) REFERENCES vesto.products(tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, variant_id) REFERENCES vesto.product_variants(tenant_id, id) ON DELETE SET NULL
);

CREATE INDEX idx_media_nas_pending ON vesto.media_assets (tenant_id, nas_archive_status)
WHERE nas_archive_status IN ('pending', 'failed');

-- ----------------------------------------------------------------------------
-- 8. INVENTORY BALANCES & IMMUTABLE STOCK LEDGER
-- ----------------------------------------------------------------------------
CREATE TABLE vesto.inventory_balances (
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    location_id uuid NOT NULL,
    variant_id uuid NOT NULL,
    on_hand_qty integer NOT NULL DEFAULT 0,
    reserved_qty integer NOT NULL DEFAULT 0 CHECK (reserved_qty >= 0),
    available_qty integer GENERATED ALWAYS AS (on_hand_qty - reserved_qty) STORED,
    reconciliation_alert boolean NOT NULL DEFAULT false,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, location_id, variant_id),
    FOREIGN KEY (tenant_id, location_id) REFERENCES vesto.locations(tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, variant_id) REFERENCES vesto.product_variants(tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE vesto.inventory_movements (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    location_id uuid NOT NULL,
    variant_id uuid NOT NULL,
    movement_type vesto.inventory_movement_type NOT NULL,
    qty_delta integer NOT NULL CHECK (qty_delta <> 0),
    balance_after integer NOT NULL,
    reference_type text NOT NULL,
    reference_id uuid,
    -- Chiave idempotente fondamentale per replay coda offline SQLite
    idempotency_key text NOT NULL,
    actor_user_id uuid REFERENCES vesto.profiles(user_id),
    device_id uuid,
    notes text,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, idempotency_key),
    FOREIGN KEY (tenant_id, location_id) REFERENCES vesto.locations(tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, variant_id) REFERENCES vesto.product_variants(tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, device_id) REFERENCES vesto.devices(tenant_id, id) ON DELETE RESTRICT
);

CREATE TRIGGER trg_inventory_movements_immutable
BEFORE UPDATE OR DELETE ON vesto.inventory_movements
FOR EACH STATEMENT EXECUTE FUNCTION vesto.prevent_audit_log_mutation();

-- ----------------------------------------------------------------------------
-- 9. POS (NON-FISCAL), CUSTOMERS & MOBILE WEBSOCKET PAIRING
-- ----------------------------------------------------------------------------
CREATE TABLE vesto.pos_customers (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    customer_code citext,
    full_name text NOT NULL,
    email citext,
    phone text,
    marketing_opt_in boolean NOT NULL DEFAULT false,
    notes text,
    legacy_atelier_customer_id text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, customer_code)
);

CREATE TABLE vesto.pos_registers (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    location_id uuid NOT NULL,
    code citext NOT NULL,
    name text NOT NULL,
    bound_device_id uuid,
    is_active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, location_id, code),
    FOREIGN KEY (tenant_id, location_id) REFERENCES vesto.locations(tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, bound_device_id) REFERENCES vesto.devices(tenant_id, id) ON DELETE SET NULL
);

CREATE TABLE vesto.pos_pairing_sessions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    register_id uuid NOT NULL,
    cassa_device_id uuid NOT NULL,
    palmare_device_id uuid,
    realtime_channel_topic text NOT NULL,
    pairing_token_sha256 char(64) NOT NULL,
    is_active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL DEFAULT (now() + interval '12 hours'),
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, register_id) REFERENCES vesto.pos_registers(tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, cassa_device_id) REFERENCES vesto.devices(tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, palmare_device_id) REFERENCES vesto.devices(tenant_id, id) ON DELETE SET NULL
);

-- Transazioni POS NON FISCALI (vendita, reso, scambio; annullo consentito SOLO da Vesto Gestione)
CREATE TABLE vesto.pos_transactions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    location_id uuid NOT NULL,
    register_id uuid NOT NULL,
    client_tx_uuid uuid NOT NULL, -- UUID generato offline in SQLite per idempotenza
    tx_number text NOT NULL,
    tx_type vesto.pos_tx_type NOT NULL,
    status vesto.pos_tx_status NOT NULL DEFAULT 'completed',
    customer_id uuid,
    origin_tx_id uuid, -- collegamento in caso di reso o scambio
    total_gross_cents bigint NOT NULL,
    total_discount_cents bigint NOT NULL DEFAULT 0 CHECK (total_discount_cents >= 0),
    total_net_cents bigint NOT NULL,
    payment_method_tag text NOT NULL DEFAULT 'unspecified', -- puramente gestionale, non fiscale
    cashier_user_id uuid NOT NULL REFERENCES vesto.profiles(user_id),
    cassa_device_id uuid NOT NULL,
    occurred_offline boolean NOT NULL DEFAULT false,
    occurred_at timestamptz NOT NULL DEFAULT now(),
    voided_at timestamptz,
    voided_by_user_id uuid REFERENCES vesto.profiles(user_id),
    voided_from_device_id uuid,
    void_reason text,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, client_tx_uuid),
    FOREIGN KEY (tenant_id, location_id) REFERENCES vesto.locations(tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, register_id) REFERENCES vesto.pos_registers(tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, customer_id) REFERENCES vesto.pos_customers(tenant_id, id) ON DELETE SET NULL,
    FOREIGN KEY (tenant_id, origin_tx_id) REFERENCES vesto.pos_transactions(tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, cassa_device_id) REFERENCES vesto.devices(tenant_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (tenant_id, voided_from_device_id) REFERENCES vesto.devices(tenant_id, id) ON DELETE RESTRICT,
    CHECK (
        (status = 'completed' AND voided_at IS NULL)
        OR (status = 'voided' AND voided_at IS NOT NULL AND voided_by_user_id IS NOT NULL AND length(trim(COALESCE(void_reason, ''))) >= 3)
    )
);

CREATE TABLE vesto.pos_transaction_lines (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    tx_id uuid NOT NULL,
    line_no smallint NOT NULL,
    variant_id uuid NOT NULL,
    scanned_barcode text NOT NULL,
    direction smallint NOT NULL CHECK (direction IN (-1, 1)), -- -1 uscita merce (vendita), +1 rientro merce (reso)
    qty integer NOT NULL CHECK (qty > 0),
    unit_price_cents bigint NOT NULL CHECK (unit_price_cents >= 0),
    discount_cents bigint NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
    line_net_cents bigint NOT NULL,
    UNIQUE (tenant_id, tx_id, line_no),
    FOREIGN KEY (tenant_id, tx_id) REFERENCES vesto.pos_transactions(tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, variant_id) REFERENCES vesto.product_variants(tenant_id, id) ON DELETE RESTRICT
);

-- ----------------------------------------------------------------------------
-- 10. CUSTOMIZABLE LABELS (ZPL & PDF) & SELECTIVE DRESTIGE COMMERCE SYNC
-- ----------------------------------------------------------------------------
CREATE TABLE vesto.label_templates (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    name text NOT NULL,
    shape text NOT NULL DEFAULT 'rectangle', -- rectangle, butterfly_hangtag, jewelry_loop, fold_over
    width_mm numeric(6,2) NOT NULL CHECK (width_mm > 0),
    height_mm numeric(6,2) NOT NULL CHECK (height_mm > 0),
    printer_dpi smallint NOT NULL DEFAULT 203 CHECK (printer_dpi IN (203, 300, 600)),
    layout_schema_json jsonb NOT NULL, -- coordinate, campi dinamici (modello, taglia, colore, prezzo, EAN-13)
    zpl_template_override text,
    is_default boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id)
);

CREATE TABLE vesto.commerce_channels (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    code citext NOT NULL, -- es. 'drestige'
    name text NOT NULL,
    adapter_type text NOT NULL DEFAULT 'drestige_rest_v1',
    endpoint_config_json jsonb NOT NULL DEFAULT '{}'::jsonb,
    is_enabled boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    UNIQUE (tenant_id, code)
);

-- Carrello / Lotto di selezione pubblicazione o revoca e-commerce
CREATE TABLE vesto.commerce_sync_batches (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    channel_id uuid NOT NULL,
    selection_scope text NOT NULL CHECK (selection_scope IN ('product', 'variant', 'collection', 'cart_lot')),
    operation text NOT NULL CHECK (operation IN ('publish', 'update', 'revoke')),
    filter_or_cart_json jsonb NOT NULL,
    created_by_user_id uuid NOT NULL REFERENCES vesto.profiles(user_id),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, channel_id) REFERENCES vesto.commerce_channels(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE vesto.commerce_publications (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    channel_id uuid NOT NULL,
    product_id uuid NOT NULL,
    variant_id uuid NOT NULL,
    last_batch_id uuid,
    is_published boolean NOT NULL DEFAULT false,
    sync_status vesto.commerce_sync_status NOT NULL DEFAULT 'draft',
    external_product_id text,
    external_variant_id text,
    last_synced_qty integer,
    retry_count smallint NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
    next_retry_at timestamptz,
    last_error text,
    published_at timestamptz,
    revoked_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, channel_id, variant_id),
    FOREIGN KEY (tenant_id, channel_id) REFERENCES vesto.commerce_channels(tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, product_id) REFERENCES vesto.products(tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, variant_id) REFERENCES vesto.product_variants(tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, last_batch_id) REFERENCES vesto.commerce_sync_batches(tenant_id, id) ON DELETE SET NULL
);

CREATE INDEX idx_commerce_pub_retry ON vesto.commerce_publications (sync_status, next_retry_at)
WHERE sync_status IN ('queued', 'failed', 'revoking');

-- ----------------------------------------------------------------------------
-- 11. AI ASSISTANT: PGVECTOR VISUAL EMBEDDINGS, QUOTAS & USAGE LOGS
-- ----------------------------------------------------------------------------
CREATE TABLE vesto.variant_visual_embeddings (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    product_id uuid NOT NULL,
    variant_id uuid NOT NULL,
    media_asset_id uuid NOT NULL,
    embedding_model text NOT NULL DEFAULT 'siglip-base-patch16-384-768d',
    embedding vector(768) NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, media_asset_id, embedding_model),
    FOREIGN KEY (tenant_id, product_id) REFERENCES vesto.products(tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, variant_id) REFERENCES vesto.product_variants(tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, media_asset_id) REFERENCES vesto.media_assets(tenant_id, id) ON DELETE CASCADE
);

-- Indice HNSW su distanza coseno per ricerca top-K a bassa latenza
CREATE INDEX idx_variant_embeddings_hnsw
ON vesto.variant_visual_embeddings
USING hnsw (embedding vector_cosine_ops)
WITH (m = 16, ef_construction = 64);

CREATE INDEX idx_variant_embeddings_tenant ON vesto.variant_visual_embeddings (tenant_id, variant_id);

CREATE TABLE vesto.ai_tenant_quotas (
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    period_month char(7) NOT NULL CHECK (period_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'), -- YYYY-MM
    max_requests integer NOT NULL DEFAULT 5000 CHECK (max_requests >= 0),
    used_requests integer NOT NULL DEFAULT 0 CHECK (used_requests >= 0),
    max_tokens bigint NOT NULL DEFAULT 5000000 CHECK (max_tokens >= 0),
    used_tokens bigint NOT NULL DEFAULT 0 CHECK (used_tokens >= 0),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, period_month)
);

CREATE TABLE vesto.ai_usage_logs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    actor_user_id uuid NOT NULL REFERENCES vesto.profiles(user_id),
    device_id uuid,
    action_type text NOT NULL CHECK (action_type IN ('visual_garment_search', 'readonly_stock_assistant')),
    tool_calls_json jsonb NOT NULL DEFAULT '[]'::jsonb,
    top_k_variant_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
    tokens_input integer NOT NULL DEFAULT 0,
    tokens_output integer NOT NULL DEFAULT 0,
    latency_ms integer NOT NULL DEFAULT 0,
    status text NOT NULL CHECK (status IN ('ok', 'rate_limited', 'feature_disabled', 'error')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (tenant_id, device_id) REFERENCES vesto.devices(tenant_id, id) ON DELETE SET NULL
);

CREATE INDEX idx_ai_usage_tenant_time ON vesto.ai_usage_logs (tenant_id, created_at DESC);

-- ----------------------------------------------------------------------------
-- 12. ONE-SHOT ATELIER XML CUTOVER STAGING & QUARANTINE
-- ----------------------------------------------------------------------------
CREATE TABLE vesto.atelier_import_runs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    status text NOT NULL CHECK (status IN ('staging', 'validated', 'dry_run_ready', 'committed', 'aborted')),
    files_manifest_json jsonb NOT NULL, -- SHA-256 e conteggi dei 5 XML
    cutover_report_json jsonb NOT NULL DEFAULT '{}'::jsonb,
    started_by_user_id uuid NOT NULL REFERENCES vesto.profiles(user_id),
    started_at timestamptz NOT NULL DEFAULT now(),
    committed_at timestamptz,
    UNIQUE (tenant_id, id)
);

CREATE TABLE vesto.atelier_staging_records (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    import_run_id uuid NOT NULL,
    source_file vesto.atelier_file_type NOT NULL,
    xml_row_index integer NOT NULL,
    source_primary_key text,
    mm_id_taglie_righe text,
    rf_record_id text,
    cancellato_flag boolean NOT NULL DEFAULT false,
    li_cancellato_flag boolean NOT NULL DEFAULT false,
    logical_variant_key text,
    raw_xml_json jsonb NOT NULL,
    normalized_json jsonb,
    record_status vesto.atelier_record_status NOT NULL DEFAULT 'valid',
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, id),
    FOREIGN KEY (tenant_id, import_run_id) REFERENCES vesto.atelier_import_runs(tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_atelier_staging_run_keys
ON vesto.atelier_staging_records (tenant_id, import_run_id, source_file, mm_id_taglie_righe, rf_record_id);

CREATE TABLE vesto.atelier_quarantine_records (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES vesto.tenants(id) ON DELETE RESTRICT,
    import_run_id uuid NOT NULL,
    staging_record_id uuid NOT NULL,
    source_file vesto.atelier_file_type NOT NULL,
    anomaly_code text NOT NULL, -- es. DUPLICATE_MM_ID_TAGLIE_RIGHE, ORPHAN_DISPONIBILITA, INVALID_SUPPLIER_EAN, COLLIDING_ACTIVE_VARIANT
    anomaly_message text NOT NULL,
    resolution_action text CHECK (resolution_action IN ('unresolved', 'skip_confirmed', 'merged_manual', 'aliased_barcode')),
    resolved_by_user_id uuid REFERENCES vesto.profiles(user_id),
    resolved_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (tenant_id, import_run_id) REFERENCES vesto.atelier_import_runs(tenant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (tenant_id, staging_record_id) REFERENCES vesto.atelier_staging_records(tenant_id, id) ON DELETE CASCADE
);

-- ----------------------------------------------------------------------------
-- 13. ENABLE & FORCE ROW LEVEL SECURITY ON EVERY SINGLE TABLE
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    v_tbl text;
    v_tables text[] := ARRAY[
        'tenants',
        'locations',
        'tenant_ean_policies',
        'profiles',
        'tenant_memberships',
        'onboarding_progress',
        'licenses',
        'devices',
        'device_leases',
        'device_heartbeats',
        'diagnostic_bundles',
        'remote_support_sessions',
        'audit_logs',
        'brands',
        'seasons',
        'categories',
        'products',
        'product_variants',
        'variant_barcodes',
        'price_lists',
        'variant_prices',
        'media_assets',
        'inventory_balances',
        'inventory_movements',
        'pos_customers',
        'pos_registers',
        'pos_pairing_sessions',
        'pos_transactions',
        'pos_transaction_lines',
        'label_templates',
        'commerce_channels',
        'commerce_sync_batches',
        'commerce_publications',
        'variant_visual_embeddings',
        'ai_tenant_quotas',
        'ai_usage_logs',
        'atelier_import_runs',
        'atelier_staging_records',
        'atelier_quarantine_records'
    ];
BEGIN
    FOREACH v_tbl IN ARRAY v_tables LOOP
        EXECUTE format('ALTER TABLE vesto.%I ENABLE ROW LEVEL SECURITY;', v_tbl);
        EXECUTE format('ALTER TABLE vesto.%I FORCE ROW LEVEL SECURITY;', v_tbl);
    END LOOP;
END;
$$;

-- Blindatura privilegi SQL su tabelle append-only
REVOKE UPDATE, DELETE, TRUNCATE ON vesto.audit_logs FROM PUBLIC;
REVOKE UPDATE, DELETE, TRUNCATE ON vesto.inventory_movements FROM PUBLIC;

-- ----------------------------------------------------------------------------
-- 14. ROW LEVEL SECURITY POLICIES (ROLE-BASED + DEVICE HEALTH + OPT-IN SUPPORT)
-- ----------------------------------------------------------------------------

-- PROFILES
CREATE POLICY profiles_self_select ON vesto.profiles
    FOR SELECT USING (user_id = vesto_auth.current_user_id());

CREATE POLICY profiles_same_tenant_select ON vesto.profiles
    FOR SELECT USING (
        EXISTS (
            SELECT 1
            FROM vesto.tenant_memberships tm
            WHERE tm.user_id = vesto.profiles.user_id
              AND tm.tenant_id = vesto_auth.current_tenant_id()
              AND vesto_auth.has_tenant_role(tm.tenant_id, NULL)
        )
    );

CREATE POLICY profiles_self_update ON vesto.profiles
    FOR UPDATE USING (user_id = vesto_auth.current_user_id())
    WITH CHECK (user_id = vesto_auth.current_user_id() AND is_platform_support_agent = false);

-- TENANTS
CREATE POLICY tenants_member_select ON vesto.tenants
    FOR SELECT USING (
        id = vesto_auth.current_tenant_id()
        AND (
            vesto_auth.has_tenant_role(id, NULL)
            OR vesto_auth.has_active_support_session(id)
        )
    );

CREATE POLICY tenants_owner_admin_update ON vesto.tenants
    FOR UPDATE USING (
        id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(id, ARRAY['owner', 'admin']::vesto.app_role[])
        AND vesto_auth.is_calling_device_healthy(id)
    )
    WITH CHECK (
        id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(id, ARRAY['owner', 'admin']::vesto.app_role[])
    );

-- TENANT MEMBERSHIPS & ONBOARDING & EAN POLICIES
CREATE POLICY memberships_tenant_select ON vesto.tenant_memberships
    FOR SELECT USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND (vesto_auth.has_tenant_role(tenant_id, NULL) OR user_id = vesto_auth.current_user_id())
    );

CREATE POLICY memberships_admin_write ON vesto.tenant_memberships
    FOR ALL USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin']::vesto.app_role[])
        AND vesto_auth.is_calling_device_healthy(tenant_id)
    )
    WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin']::vesto.app_role[])
    );

CREATE POLICY ean_policies_select ON vesto.tenant_ean_policies
    FOR SELECT USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, NULL)
    );

CREATE POLICY onboarding_owner_all ON vesto.onboarding_progress
    FOR ALL USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin']::vesto.app_role[])
    )
    WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin']::vesto.app_role[])
    );

-- LOCATIONS
CREATE POLICY locations_tenant_select ON vesto.locations
    FOR SELECT USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND (vesto_auth.has_tenant_role(tenant_id, NULL) OR vesto_auth.has_active_support_session(tenant_id))
    );

CREATE POLICY locations_admin_write ON vesto.locations
    FOR ALL USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin']::vesto.app_role[])
        AND vesto_auth.is_calling_device_healthy(tenant_id)
    )
    WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin']::vesto.app_role[])
    );

-- LICENSING, DEVICES, HEARTBEATS & REMOTE SUPPORT
CREATE POLICY licenses_select ON vesto.licenses
    FOR SELECT USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND (vesto_auth.has_tenant_role(tenant_id, NULL) OR vesto_auth.has_active_support_session(tenant_id))
    );

CREATE POLICY devices_select ON vesto.devices
    FOR SELECT USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND (vesto_auth.has_tenant_role(tenant_id, NULL) OR vesto_auth.has_active_support_session(tenant_id))
    );

CREATE POLICY devices_admin_manage ON vesto.devices
    FOR UPDATE USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin']::vesto.app_role[])
    )
    WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin']::vesto.app_role[])
    );

CREATE POLICY device_leases_select ON vesto.device_leases
    FOR SELECT USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, NULL)
    );

CREATE POLICY heartbeats_select ON vesto.device_heartbeats
    FOR SELECT USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND (
            vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin', 'store_manager']::vesto.app_role[])
            OR vesto_auth.has_active_support_session(tenant_id)
        )
    );

CREATE POLICY heartbeats_insert ON vesto.device_heartbeats
    FOR INSERT WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, NULL)
        AND device_id = vesto_auth.current_device_id()
    );

CREATE POLICY diagnostic_bundles_select ON vesto.diagnostic_bundles
    FOR SELECT USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND (
            vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin', 'store_manager']::vesto.app_role[])
            OR vesto_auth.has_active_support_session(tenant_id)
        )
    );

CREATE POLICY diagnostic_bundles_insert ON vesto.diagnostic_bundles
    FOR INSERT WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, NULL)
    );

CREATE POLICY remote_support_tenant_manage ON vesto.remote_support_sessions
    FOR ALL USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND (
            vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin', 'store_manager']::vesto.app_role[])
            OR vesto_auth.has_active_support_session(tenant_id)
        )
    )
    WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin', 'store_manager']::vesto.app_role[])
    );

-- AUDIT LOGS (Append-only: SOLO SELECT per owner/admin/supporto attivo e INSERT per membri attivi)
CREATE POLICY audit_logs_select ON vesto.audit_logs
    FOR SELECT USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND (
            vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin']::vesto.app_role[])
            OR vesto_auth.has_active_support_session(tenant_id)
        )
    );

CREATE POLICY audit_logs_append_insert ON vesto.audit_logs
    FOR INSERT WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND (vesto_auth.has_tenant_role(tenant_id, NULL) OR vesto_auth.has_active_support_session(tenant_id))
    );

-- CATALOG, VARIANTS, BARCODES, PRICES & MEDIA
DO $$
DECLARE
    v_cat_tbl text;
    v_cat_tables text[] := ARRAY[
        'brands',
        'seasons',
        'categories',
        'products',
        'product_variants',
        'variant_barcodes',
        'price_lists',
        'variant_prices',
        'media_assets',
        'label_templates'
    ];
BEGIN
    FOREACH v_cat_tbl IN ARRAY v_cat_tables LOOP
        EXECUTE format($pol$
            CREATE POLICY %I ON vesto.%I
            FOR SELECT USING (
                tenant_id = vesto_auth.current_tenant_id()
                AND vesto_auth.has_tenant_role(tenant_id, NULL)
                AND vesto_auth.is_calling_device_healthy(tenant_id)
            );
        $pol$, v_cat_tbl || '_tenant_read', v_cat_tbl);

        EXECUTE format($pol$
            CREATE POLICY %I ON vesto.%I
            FOR ALL USING (
                tenant_id = vesto_auth.current_tenant_id()
                AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin', 'store_manager', 'warehouse_op']::vesto.app_role[])
                AND vesto_auth.is_calling_device_healthy(tenant_id)
            )
            WITH CHECK (
                tenant_id = vesto_auth.current_tenant_id()
                AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin', 'store_manager', 'warehouse_op']::vesto.app_role[])
                AND vesto_auth.is_calling_device_healthy(tenant_id)
            );
        $pol$, v_cat_tbl || '_backoffice_write', v_cat_tbl);
    END LOOP;
END;
$$;

-- Permesso specifico per upload foto capi anche da mobile_op su media_assets
CREATE POLICY media_assets_mobile_upload ON vesto.media_assets
    FOR INSERT WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['mobile_op', 'cashier']::vesto.app_role[])
        AND vesto_auth.is_calling_device_healthy(tenant_id)
    );

-- INVENTORY BALANCES & MOVEMENTS (Lettura su tutto il tenant per visibilita giacenze multi-negozio!)
CREATE POLICY inventory_balances_tenant_read ON vesto.inventory_balances
    FOR SELECT USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, NULL)
        AND vesto_auth.is_calling_device_healthy(tenant_id)
    );

CREATE POLICY inventory_movements_tenant_read ON vesto.inventory_movements
    FOR SELECT USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin', 'store_manager', 'warehouse_op']::vesto.app_role[])
        AND vesto_auth.is_calling_device_healthy(tenant_id)
    );

-- POS TABLES
CREATE POLICY pos_customers_read_write ON vesto.pos_customers
    FOR ALL USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin', 'store_manager', 'cashier']::vesto.app_role[])
        AND vesto_auth.is_calling_device_healthy(tenant_id)
    )
    WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin', 'store_manager', 'cashier']::vesto.app_role[])
        AND vesto_auth.is_calling_device_healthy(tenant_id)
    );

CREATE POLICY pos_registers_read ON vesto.pos_registers
    FOR SELECT USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, NULL)
    );

CREATE POLICY pos_pairing_read_write ON vesto.pos_pairing_sessions
    FOR ALL USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin', 'store_manager', 'cashier', 'mobile_op']::vesto.app_role[])
        AND vesto_auth.is_calling_device_healthy(tenant_id)
    )
    WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin', 'store_manager', 'cashier', 'mobile_op']::vesto.app_role[])
        AND vesto_auth.is_calling_device_healthy(tenant_id)
    );

CREATE POLICY pos_tx_location_read ON vesto.pos_transactions
    FOR SELECT USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_location_access(tenant_id, location_id, ARRAY['owner', 'admin', 'store_manager', 'cashier']::vesto.app_role[])
        AND vesto_auth.is_calling_device_healthy(tenant_id)
    );

CREATE POLICY pos_tx_lines_read ON vesto.pos_transaction_lines
    FOR SELECT USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin', 'store_manager', 'cashier']::vesto.app_role[])
        AND vesto_auth.is_calling_device_healthy(tenant_id)
    );

-- COMMERCE SYNC (Drestige)
CREATE POLICY commerce_channels_backoffice ON vesto.commerce_channels
    FOR ALL USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin', 'warehouse_op']::vesto.app_role[])
    )
    WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin', 'warehouse_op']::vesto.app_role[])
    );

CREATE POLICY commerce_batches_backoffice ON vesto.commerce_sync_batches
    FOR ALL USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin', 'warehouse_op']::vesto.app_role[])
    )
    WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin', 'warehouse_op']::vesto.app_role[])
    );

CREATE POLICY commerce_publications_backoffice ON vesto.commerce_publications
    FOR ALL USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin', 'store_manager', 'warehouse_op']::vesto.app_role[])
    )
    WITH CHECK (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin', 'warehouse_op']::vesto.app_role[])
    );

-- AI ASSISTANT (Filtrato sia da tenant_id sia dal feature flag ai_assistant_enabled!)
CREATE POLICY embeddings_tenant_read ON vesto.variant_visual_embeddings
    FOR SELECT USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, NULL)
        AND vesto_auth.is_calling_device_healthy(tenant_id)
        AND EXISTS (
            SELECT 1 FROM vesto.tenants t
            WHERE t.id = tenant_id
              AND COALESCE((t.features ->> 'ai_assistant_enabled')::boolean, false) = true
        )
    );

CREATE POLICY ai_quotas_tenant_read ON vesto.ai_tenant_quotas
    FOR SELECT USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, NULL)
    );

CREATE POLICY ai_usage_logs_admin_read ON vesto.ai_usage_logs
    FOR SELECT USING (
        tenant_id = vesto_auth.current_tenant_id()
        AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin']::vesto.app_role[])
    );

-- ATELIER ONE-SHOT IMPORT (Solo owner/admin)
DO $$
DECLARE
    v_at_tbl text;
    v_at_tables text[] := ARRAY[
        'atelier_import_runs',
        'atelier_staging_records',
        'atelier_quarantine_records'
    ];
BEGIN
    FOREACH v_at_tbl IN ARRAY v_at_tables LOOP
        EXECUTE format($pol$
            CREATE POLICY %I ON vesto.%I
            FOR ALL USING (
                tenant_id = vesto_auth.current_tenant_id()
                AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin']::vesto.app_role[])
            )
            WITH CHECK (
                tenant_id = vesto_auth.current_tenant_id()
                AND vesto_auth.has_tenant_role(tenant_id, ARRAY['owner', 'admin']::vesto.app_role[])
            );
        $pol$, v_at_tbl || '_owner_admin', v_at_tbl);
    END LOOP;
END;
$$;

-- ----------------------------------------------------------------------------
-- 15. ATOMIC DOMAIN RPC FUNCTIONS (TRANSACTIONS & SECURITY BOUNDARIES)
-- ----------------------------------------------------------------------------

-- 15.1 Allocazione atomica di un nuovo EAN-13 interno immutabile per il tenant
CREATE OR REPLACE FUNCTION vesto.rpc_allocate_internal_ean13(p_tenant_id uuid)
RETURNS char(13)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = vesto, extensions, pg_temp
AS $$
DECLARE
    v_prefix char(3);
    v_next_seq bigint;
    v_payload12 text;
    v_ean13 char(13);
BEGIN
    IF p_tenant_id IS DISTINCT FROM vesto_auth.current_tenant_id()
       OR NOT vesto_auth.has_tenant_role(p_tenant_id, ARRAY['owner', 'admin', 'warehouse_op']::vesto.app_role[]) THEN
        RAISE EXCEPTION 'Unauthorized internal EAN-13 allocation' USING ERRCODE = '42501';
    END IF;

    UPDATE vesto.tenant_ean_policies
       SET last_allocated_seq = last_allocated_seq + 1,
           updated_at = clock_timestamp()
     WHERE tenant_id = p_tenant_id
     RETURNING gs1_internal_prefix, last_allocated_seq
      INTO v_prefix, v_next_seq;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'EAN policy missing for tenant %', p_tenant_id USING ERRCODE = 'P0002';
    END IF;

    v_payload12 := v_prefix || lpad(v_next_seq::text, 9, '0');
    v_ean13 := vesto.compute_ean13_check_digit(v_payload12)::char(13);
    RETURN v_ean13;
END;
$$;

-- 15.2 Controllo anti-rollback orologio e aggiornamento stato device (clock_tampered)
CREATE OR REPLACE FUNCTION vesto.rpc_validate_device_clock_and_touch(
    p_tenant_id uuid,
    p_device_id uuid,
    p_client_clock_utc timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = vesto, extensions, pg_temp
AS $$
DECLARE
    v_dev vesto.devices%ROWTYPE;
    v_lic vesto.licenses%ROWTYPE;
    v_now timestamptz := clock_timestamp();
    v_tolerance interval;
BEGIN
    IF p_tenant_id IS DISTINCT FROM vesto_auth.current_tenant_id()
       OR NOT vesto_auth.has_tenant_role(p_tenant_id, NULL) THEN
        RAISE EXCEPTION 'Unauthorized device touch' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_dev
      FROM vesto.devices
     WHERE tenant_id = p_tenant_id AND id = p_device_id
     FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Device % not registered for tenant', p_device_id USING ERRCODE = 'P0002';
    END IF;

    SELECT * INTO v_lic
      FROM vesto.licenses
     WHERE tenant_id = p_tenant_id AND id = v_dev.license_id;

    -- Revoca immediata alla prima chiamata utile
    IF v_dev.status = 'revoked' OR v_lic.status IN ('revoked', 'expired', 'suspended') THEN
        RETURN jsonb_build_object(
            'allowed', false,
            'device_status', v_dev.status,
            'license_status', v_lic.status,
            'server_time', v_now
        );
    END IF;

    v_tolerance := make_interval(secs => v_lic.max_clock_rollback_tolerance_sec);

    -- Rilevamento rollback orologio rispetto a last_seen_server_time
    IF p_client_clock_utc < (v_dev.last_seen_server_time - v_tolerance) THEN
        UPDATE vesto.devices
           SET status = 'clock_tampered',
               last_client_reported_time = p_client_clock_utc,
               clock_tampered_detected_at = v_now
         WHERE tenant_id = p_tenant_id AND id = p_device_id;

        INSERT INTO vesto.audit_logs (
            tenant_id, actor_user_id, device_id, module, action_code,
            entity_type, entity_id, before_json, after_json
        ) VALUES (
            p_tenant_id, vesto_auth.current_user_id(), p_device_id, 'licensing', 'DEVICE_CLOCK_TAMPERED',
            'device', p_device_id::text,
            jsonb_build_object('status', v_dev.status, 'last_seen_server_time', v_dev.last_seen_server_time),
            jsonb_build_object('status', 'clock_tampered', 'client_reported_time', p_client_clock_utc, 'server_time', v_now)
        );

        RETURN jsonb_build_object(
            'allowed', false,
            'device_status', 'clock_tampered',
            'last_seen_server_time', v_dev.last_seen_server_time,
            'server_time', v_now
        );
    END IF;

    IF v_dev.status <> 'active' THEN
        RETURN jsonb_build_object(
            'allowed', false,
            'device_status', v_dev.status,
            'server_time', v_now
        );
    END IF;

    UPDATE vesto.devices
       SET last_seen_server_time = GREATEST(v_dev.last_seen_server_time, v_now),
           last_client_reported_time = p_client_clock_utc
     WHERE tenant_id = p_tenant_id AND id = p_device_id;

    RETURN jsonb_build_object(
        'allowed', true,
        'device_status', 'active',
        'server_time', v_now,
        'offline_grace_until', v_now + make_interval(hours => v_lic.offline_grace_hours)
    );
END;
$$;

-- 15.3 Annullo Transazione POS (Riservato ESCLUSIVAMENTE a Vesto Gestione: owner/admin/store_manager)
CREATE OR REPLACE FUNCTION vesto.rpc_void_pos_transaction(
    p_tenant_id uuid,
    p_tx_id uuid,
    p_void_reason text
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = vesto, extensions, pg_temp
AS $$
DECLARE
    v_tx vesto.pos_transactions%ROWTYPE;
    v_calling_device_id uuid := vesto_auth.current_device_id();
    v_calling_app vesto.client_app_type;
    v_line RECORD;
    v_new_balance integer;
BEGIN
    IF p_tenant_id IS DISTINCT FROM vesto_auth.current_tenant_id() THEN
        RAISE EXCEPTION 'Tenant mismatch' USING ERRCODE = '42501';
    END IF;

    SELECT * INTO v_tx
      FROM vesto.pos_transactions
     WHERE tenant_id = p_tenant_id AND id = p_tx_id
     FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'POS transaction % not found', p_tx_id USING ERRCODE = 'P0002';
    END IF;

    -- Blocco RBAC: il ruolo 'cashier' NON puo MAI eseguire annulli
    IF NOT vesto_auth.has_location_access(
        p_tenant_id,
        v_tx.location_id,
        ARRAY['owner', 'admin', 'store_manager']::vesto.app_role[]
    ) THEN
        RAISE EXCEPTION 'POS void requires Gestione privileges (owner, admin, or store_manager)'
            USING ERRCODE = '42501';
    END IF;

    -- Blocco applicativo: il dispositivo chiamante non puo essere Vesto Cassa
    IF v_calling_device_id IS NOT NULL THEN
        SELECT app_type INTO v_calling_app
          FROM vesto.devices
         WHERE tenant_id = p_tenant_id AND id = v_calling_device_id AND status = 'active';

        IF v_calling_app IS DISTINCT FROM 'vesto_gestione' THEN
            RAISE EXCEPTION 'POS void can only be executed from Vesto Gestione'
                USING ERRCODE = '42501';
        END IF;
    END IF;

    IF v_tx.status = 'voided' THEN
        RETURN v_tx.id; -- Idempotente
    END IF;

    UPDATE vesto.pos_transactions
       SET status = 'voided',
           voided_at = clock_timestamp(),
           voided_by_user_id = vesto_auth.current_user_id(),
           voided_from_device_id = v_calling_device_id,
           void_reason = trim(p_void_reason)
     WHERE tenant_id = p_tenant_id AND id = p_tx_id;

    -- Ripristino atomico giacenze tramite movimenti compensativi immutabili
    FOR v_line IN
        SELECT * FROM vesto.pos_transaction_lines
         WHERE tenant_id = p_tenant_id AND tx_id = p_tx_id
         ORDER BY line_no
    LOOP
        INSERT INTO vesto.inventory_balances (tenant_id, location_id, variant_id, on_hand_qty)
        VALUES (p_tenant_id, v_tx.location_id, v_line.variant_id, (-1 * v_line.direction * v_line.qty))
        ON CONFLICT (tenant_id, location_id, variant_id)
        DO UPDATE SET
            on_hand_qty = vesto.inventory_balances.on_hand_qty + (-1 * v_line.direction * v_line.qty),
            reconciliation_alert = (vesto.inventory_balances.on_hand_qty + (-1 * v_line.direction * v_line.qty) < 0),
            updated_at = clock_timestamp()
        RETURNING on_hand_qty INTO v_new_balance;

        INSERT INTO vesto.inventory_movements (
            tenant_id, location_id, variant_id, movement_type, qty_delta, balance_after,
            reference_type, reference_id, idempotency_key, actor_user_id, device_id, notes
        ) VALUES (
            p_tenant_id, v_tx.location_id, v_line.variant_id, 'pos_void_reversal',
            (-1 * v_line.direction * v_line.qty), v_new_balance,
            'pos_transaction_void', p_tx_id,
            format('void:%s:line:%s', p_tx_id, v_line.line_no),
            vesto_auth.current_user_id(), v_calling_device_id, trim(p_void_reason)
        );
    END LOOP;

    INSERT INTO vesto.audit_logs (
        tenant_id, actor_user_id, device_id, module, action_code,
        entity_type, entity_id, before_json, after_json
    ) VALUES (
        p_tenant_id, vesto_auth.current_user_id(), v_calling_device_id, 'pos', 'POS_TX_VOIDED',
        'pos_transaction', p_tx_id::text,
        jsonb_build_object('status', 'completed'),
        jsonb_build_object('status', 'voided', 'void_reason', trim(p_void_reason))
    );

    RETURN p_tx_id;
END;
$$;

-- 15.4 AI Assistant Read-Only Visual Search (pgvector Top-K + Deterministic SQL Stock)
-- Eseguita come SECURITY INVOKER in modo da rispettare SEMPRE la FORCE RLS del chiamante!
CREATE OR REPLACE FUNCTION vesto.rpc_ai_visual_stock_search(
    p_query_embedding vector(768),
    p_top_k integer DEFAULT 5
)
RETURNS TABLE (
    variant_id uuid,
    product_id uuid,
    model_code text,
    product_name text,
    variant_code text,
    color_label text,
    size_code text,
    internal_ean13 char(13),
    cosine_similarity double precision,
    locations_stock_json jsonb
)
LANGUAGE sql
STABLE
SECURITY INVOKER
AS $$
    WITH candidate_variants AS (
        SELECT
            vve.variant_id,
            MAX(1 - (vve.embedding <=> p_query_embedding)) AS similarity
        FROM vesto.variant_visual_embeddings vve
        WHERE vve.tenant_id = vesto_auth.current_tenant_id()
        GROUP BY vve.variant_id
        ORDER BY MAX(1 - (vve.embedding <=> p_query_embedding)) DESC
        LIMIT LEAST(GREATEST(p_top_k, 1), 20)
    )
    SELECT
        pv.id AS variant_id,
        p.id AS product_id,
        pv.model_code::text,
        p.name AS product_name,
        pv.variant_code::text,
        pv.color_label,
        pv.size_code::text,
        pv.internal_ean13,
        cv.similarity AS cosine_similarity,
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
    FROM candidate_variants cv
    JOIN vesto.product_variants pv
      ON pv.tenant_id = vesto_auth.current_tenant_id() AND pv.id = cv.variant_id
    JOIN vesto.products p
      ON p.tenant_id = pv.tenant_id AND p.id = pv.product_id
    ORDER BY cv.similarity DESC;
$$;

COMMIT;
