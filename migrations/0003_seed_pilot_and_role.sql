-- Sync with live Supabase migration: pilot shop metadata + least-privilege docprint_app role
INSERT INTO shops (slug, display_name, timezone, retention_hours, require_paid_for_download)
VALUES ('pilot', 'DocPrint Pilot Shop', 'Asia/Kolkata', 24, true)
ON CONFLICT (slug) DO NOTHING;

INSERT INTO shop_settings (shop_id, receipt_subtitle, receipt_footer, receipt_width_mm, currency)
SELECT id, 'Self-Service Print Studio', 'Files auto-deleted within 24h', 58, 'INR'
FROM shops WHERE slug = 'pilot'
ON CONFLICT (shop_id) DO NOTHING;

INSERT INTO shop_ai_settings (shop_id, mode, paused, daily_budget_usd)
SELECT id, 'SUGGEST_ONLY', false, 0.50
FROM shops WHERE slug = 'pilot'
ON CONFLICT (shop_id) DO NOTHING;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'docprint_app') THEN
    CREATE ROLE docprint_app NOLOGIN;
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO docprint_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO docprint_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO docprint_app;
REVOKE UPDATE, DELETE, TRUNCATE ON ai_audit_logs FROM docprint_app;
GRANT SELECT, INSERT ON ai_audit_logs TO docprint_app;
