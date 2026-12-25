-- SECURITY DEFINER bootstrap lookup functions so least-privilege docprint_app
-- can resolve opaque tokens / shop slugs before setting SET LOCAL app.shop_id under FORCE RLS.
-- Zero customer PII returned; strictly hash/slug keyed lookups.

CREATE OR REPLACE FUNCTION dp_lookup_shop_by_slug(p_slug text)
RETURNS TABLE (id uuid, display_name text, retention_hours integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT s.id, s.display_name, s.retention_hours
  FROM shops s
  WHERE s.slug = p_slug
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION dp_lookup_job_shop(p_job_id uuid, p_token_hash text)
RETURNS TABLE (shop_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT j.shop_id
  FROM jobs j
  WHERE j.id = p_job_id
    AND j.job_token_hash = p_token_hash
    AND j.wiped_at IS NULL
    AND j.expires_at > now()
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION dp_lookup_admin_session_shop(p_token_hash text)
RETURNS TABLE (shop_id uuid, admin_user_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT s.shop_id, s.admin_user_id
  FROM admin_sessions s
  JOIN admin_users u ON u.id = s.admin_user_id
  WHERE s.token_hash = p_token_hash
    AND s.revoked_at IS NULL
    AND s.expires_at > now()
    AND s.idle_expires_at > now()
    AND u.active = true
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION dp_lookup_grant_shop(p_token_hash text)
RETURNS TABLE (shop_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT g.shop_id
  FROM export_grants g
  WHERE g.token_hash = p_token_hash
    AND g.mode = 'download_once'
    AND g.revoked_at IS NULL
    AND g.consumed_at IS NULL
    AND g.expires_at > now()
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION dp_lookup_shop_by_slug(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dp_lookup_job_shop(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dp_lookup_admin_session_shop(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION dp_lookup_grant_shop(text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION dp_lookup_shop_by_slug(text) TO docprint_app;
GRANT EXECUTE ON FUNCTION dp_lookup_job_shop(uuid, text) TO docprint_app;
GRANT EXECUTE ON FUNCTION dp_lookup_admin_session_shop(text) TO docprint_app;
GRANT EXECUTE ON FUNCTION dp_lookup_grant_shop(text) TO docprint_app;
