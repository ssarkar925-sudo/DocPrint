-- Sync repo migrations with live Supabase (fadfzgwilexsmqaaaswc) RLS state
ALTER TABLE "public"."shops" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "public"."cv_templates" ENABLE ROW LEVEL SECURITY;
