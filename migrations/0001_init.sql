-- DocPrint Studio v2 — Canonical P0 Schema (PostgreSQL 16 + RLS)
-- Lean v1 stack: pg-boss uses this same Postgres instance (no Redis needed for shops 1-500).
-- Zero customer binaries in Postgres. Zero anon table access.
-- CERT-In compliance: host Postgres/audit logs in India region, retain ai_audit_logs >=180 days, NTP sync.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Core Tenant & Settings
CREATE TABLE shops (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9-]{2,64}$'),
  display_name text NOT NULL,
  timezone text NOT NULL DEFAULT 'Asia/Kolkata',
  retention_hours integer NOT NULL DEFAULT 24 CHECK (retention_hours BETWEEN 1 AND 72),
  require_paid_for_download boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE shop_settings (
  shop_id uuid PRIMARY KEY REFERENCES shops(id) ON DELETE CASCADE,
  receipt_subtitle text NOT NULL DEFAULT '',
  receipt_footer text NOT NULL DEFAULT 'Files auto-deleted within 24h',
  receipt_width_mm smallint NOT NULL DEFAULT 58 CHECK (receipt_width_mm IN (58, 80)),
  upi_id text,
  upi_merchant_code text, -- Verified mc enables 1-tap mobile UPI Intent
  rates_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  currency text NOT NULL DEFAULT 'INR',
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE shop_ai_settings (
  shop_id uuid PRIMARY KEY REFERENCES shops(id) ON DELETE CASCADE,
  mode text NOT NULL DEFAULT 'SUGGEST_ONLY' CHECK (mode IN ('OFF', 'SUGGEST_ONLY', 'ASK_PER_JOB')),
  paused boolean NOT NULL DEFAULT false,
  daily_budget_usd numeric(8,2) NOT NULL DEFAULT 0.50 CHECK (daily_budget_usd >= 0),
  daily_spent_usd numeric(8,5) NOT NULL DEFAULT 0 CHECK (daily_spent_usd >= 0),
  budget_reset_date date NOT NULL DEFAULT CURRENT_DATE,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 2. Admin Auth & RBAC
CREATE TABLE admin_users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  email text NOT NULL,
  password_hash text NOT NULL, -- Argon2id
  pin_hash text,               -- Argon2id; ONLY for unlocking enrolled admin_devices
  pin_failed_attempts integer NOT NULL DEFAULT 0,
  pin_locked_until timestamptz,
  mfa_enabled boolean NOT NULL DEFAULT false,
  recovery_code_hashes text[] NOT NULL DEFAULT '{}', -- NIST-aligned passkey loss backup
  role text NOT NULL CHECK (role IN ('owner', 'operator')),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (shop_id, email)
);
CREATE INDEX idx_admin_users_shop_active ON admin_users (shop_id, active);

CREATE TABLE admin_devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  label text NOT NULL,
  device_key_hash text NOT NULL UNIQUE,
  trusted_for_pin boolean NOT NULL DEFAULT false,
  last_seen_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_admin_devices_shop ON admin_devices (shop_id, revoked_at);

CREATE TABLE admin_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  admin_user_id uuid NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  device_id uuid REFERENCES admin_devices(id) ON DELETE SET NULL,
  token_hash text NOT NULL UNIQUE, -- SHA-256 of opaque 256-bit __Host-dp_sess cookie
  mfa_verified boolean NOT NULL DEFAULT false,
  idle_expires_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_admin_sessions_user ON admin_sessions (admin_user_id, revoked_at);

CREATE TABLE printer_profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  name text NOT NULL,
  paper text NOT NULL DEFAULT 'A4',
  offset_x_mm numeric(6,2) NOT NULL DEFAULT 0,
  offset_y_mm numeric(6,2) NOT NULL DEFAULT 0,
  scale_percent numeric(6,2) NOT NULL DEFAULT 100
);

-- 3. Jobs, Items, Artifacts & Split-Tender Orders
CREATE TABLE jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  queue_code text NOT NULL,
  job_token_hash text NOT NULL UNIQUE, -- SHA-256 of 128-bit CSPRNG token
  status text NOT NULL DEFAULT 'draft' CHECK (status IN (
    'draft', 'uploading', 'processing', 'ready_for_review',
    'submitted', 'printing', 'printed', 'wiped', 'expired', 'failed'
  )),
  consent_notice_version text NOT NULL,
  consented_at timestamptz NOT NULL DEFAULT now(),
  payment_status text NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('unpaid', 'pending_upi', 'partial', 'paid')),
  expires_at timestamptz NOT NULL,
  wiped_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_jobs_shop_status ON jobs (shop_id, status, created_at DESC);
CREATE INDEX idx_jobs_active_expiry ON jobs (expires_at) WHERE wiped_at IS NULL;

CREATE TABLE job_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  job_id uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  sort_order integer NOT NULL DEFAULT 0,
  kind text NOT NULL CHECK (kind IN ('cv', 'collage', 'passport', 'enhanced_doc', 'school_project', 'plain_pdf')),
  storage_orig_key text, -- Strictly immutable after first write except NULL on wipe
  recipe_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'draft',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_job_items_job ON job_items (job_id, sort_order);

CREATE OR REPLACE FUNCTION enforce_immutable_orig_key() RETURNS trigger AS $$
BEGIN
  IF OLD.storage_orig_key IS NOT NULL
     AND NEW.storage_orig_key IS DISTINCT FROM OLD.storage_orig_key
     AND NEW.storage_orig_key IS NOT NULL THEN
    RAISE EXCEPTION 'storage_orig_key is immutable until wipe (NULL)';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_job_items_immutable_orig
BEFORE UPDATE ON job_items
FOR EACH ROW EXECUTE FUNCTION enforce_immutable_orig_key();

CREATE TABLE job_artifacts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  job_id uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  item_id uuid NOT NULL REFERENCES job_items(id) ON DELETE CASCADE,
  variant text NOT NULL CHECK (variant IN ('preview', 'derived', 'master', 'export_pdf')),
  storage_key text NOT NULL,
  mime_type text NOT NULL,
  width_px integer,
  height_px integer,
  byte_size bigint NOT NULL CHECK (byte_size >= 0),
  sha256 text NOT NULL,
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_artifacts_item_variant ON job_artifacts (item_id, variant);
CREATE INDEX idx_artifacts_job_live ON job_artifacts (job_id, variant) WHERE deleted_at IS NULL;

CREATE TABLE print_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  job_id uuid NOT NULL UNIQUE REFERENCES jobs(id) ON DELETE CASCADE,
  order_date date NOT NULL,
  token_number integer NOT NULL,
  status text NOT NULL DEFAULT 'queued',
  estimated_total numeric(10,2) NOT NULL DEFAULT 0,
  payment_splits_json jsonb NOT NULL DEFAULT '[]'::jsonb, -- Split tender: [{method, amountInr, reference}]
  customer_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (shop_id, order_date, token_number)
);

-- 4. 120-Template CV System
CREATE TABLE cv_templates (
  id text PRIMARY KEY,
  category text NOT NULL,
  skeleton_id text NOT NULL,
  preset_id text NOT NULL,
  spec_json jsonb NOT NULL,
  supports_photo boolean NOT NULL DEFAULT false,
  photo_slot_type text,
  locale_support text[] NOT NULL DEFAULT ARRAY['en', 'hi', 'bn'],
  is_ats_safe boolean NOT NULL DEFAULT false,
  price_tier text NOT NULL DEFAULT 'basic',
  active boolean NOT NULL DEFAULT true,
  UNIQUE (skeleton_id, preset_id)
);
CREATE INDEX idx_cv_templates_cat ON cv_templates (category, active);

CREATE TABLE cv_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  job_id uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  template_id text NOT NULL REFERENCES cv_templates(id),
  derived_photo_id uuid REFERENCES job_artifacts(id) ON DELETE SET NULL,
  original_sections_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  sections_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  locale text NOT NULL DEFAULT 'en',
  preview_seq integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_cv_drafts_job ON cv_drafts (job_id);

-- 5. Export Grants (Universal Admin Gate)
CREATE TABLE export_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  job_id uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  artifact_id uuid NOT NULL REFERENCES job_artifacts(id) ON DELETE CASCADE,
  mode text NOT NULL DEFAULT 'print_only' CHECK (mode IN ('print_only', 'download_once')),
  token_hash text,
  granted_by uuid NOT NULL REFERENCES admin_users(id),
  printer_id uuid REFERENCES printer_profiles(id),
  expires_at timestamptz NOT NULL,
  consume_count integer NOT NULL DEFAULT 0,
  consumed_at timestamptz,
  printed_at timestamptz,
  revoked_at timestamptz,
  consumer_ip inet,
  consumer_ua text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX idx_export_grants_token ON export_grants (token_hash) WHERE token_hash IS NOT NULL;
CREATE INDEX idx_export_grants_active ON export_grants (expires_at) WHERE consumed_at IS NULL AND revoked_at IS NULL;

-- 6. Zero-Autonomous-AI Gate & Immutable Audit Ledger
CREATE TABLE ai_proposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  job_id uuid NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  item_id uuid REFERENCES job_items(id) ON DELETE CASCADE,
  category text NOT NULL CHECK (category IN (
    'crop', 'rotate', 'warp', 'bg_replace', 'attire', 'enhance',
    'redact_warn', 'preset', 'price_bundle', 'cv_rewrite', 'preflight'
  )),
  summary text NOT NULL,
  diff_json jsonb NOT NULL,
  final_diff_json jsonb,
  diff_sha256 text NOT NULL CHECK (diff_sha256 ~ '^[a-f0-9]{64}$'),
  provider_model text,
  confidence numeric(4,3) CHECK (confidence BETWEEN 0 AND 1),
  estimated_cost_usd numeric(8,5) NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN (
    'pending', 'approved', 'edited', 'rejected', 'expired', 'applied', 'cancelled'
  )),
  approved_by uuid REFERENCES admin_users(id),
  decided_at timestamptz,
  applied_by uuid REFERENCES admin_users(id),
  applied_at timestamptz,
  rejection_reason text,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status IN ('pending', 'expired', 'cancelled') OR (approved_by IS NOT NULL AND decided_at IS NOT NULL))
);
CREATE INDEX idx_ai_proposals_inbox ON ai_proposals (shop_id, status, created_at DESC);
CREATE INDEX idx_ai_proposals_job ON ai_proposals (job_id, item_id);

CREATE TABLE ai_audit_logs (
  id bigserial PRIMARY KEY,
  shop_id uuid NOT NULL,
  job_id uuid,
  proposal_id uuid,
  grant_id uuid,
  actor_type text NOT NULL CHECK (actor_type IN ('ai_worker', 'owner', 'operator', 'system', 'customer')),
  actor_id uuid,
  action text NOT NULL,
  model_id text,
  cost_usd numeric(8,5) NOT NULL DEFAULT 0,
  payload_sha256 text NOT NULL,
  meta_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_audit_shop_time ON ai_audit_logs (shop_id, created_at DESC);
CREATE INDEX idx_audit_action ON ai_audit_logs (shop_id, action, created_at DESC);

CREATE OR REPLACE FUNCTION reject_audit_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ai_audit_logs is append-only; UPDATE/DELETE prohibited';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_audit_append_only
BEFORE UPDATE OR DELETE ON ai_audit_logs
FOR EACH ROW EXECUTE FUNCTION reject_audit_mutation();

-- 7. Zero-PII Shop Operations Memory
CREATE TABLE shop_ops_daily (
  shop_id uuid NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  stat_date date NOT NULL,
  rush_histogram_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  top_templates_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  top_presets_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  reprint_count integer NOT NULL DEFAULT 0,
  total_jobs integer NOT NULL DEFAULT 0,
  failure_causes_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (shop_id, stat_date)
);

-- 8. Row-Level Security (Defense-in-Depth behind API tenant scoping)
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'shop_settings', 'shop_ai_settings', 'admin_users', 'admin_devices',
    'admin_sessions', 'printer_profiles', 'jobs', 'job_items', 'job_artifacts',
    'print_orders', 'cv_drafts', 'export_grants', 'ai_proposals',
    'ai_audit_logs', 'shop_ops_daily'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (shop_id = NULLIF(current_setting(''app.shop_id'', true), '''')::uuid)',
      t
    );
  END LOOP;
END $$;

-- Least-privilege runtime role guidance (apply in production provisioning):
-- REVOKE UPDATE, DELETE, TRUNCATE ON ai_audit_logs FROM docprint_app;
-- GRANT SELECT, INSERT ON ai_audit_logs TO docprint_app;
