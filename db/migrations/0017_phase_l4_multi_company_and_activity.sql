-- Phase L4: Multi-Company Rule Filtering & Enhanced Automation Activity Columns
-- Additive, idempotent migration.

ALTER TABLE public.integration_automation_rules
  ADD COLUMN IF NOT EXISTS department TEXT,
  ADD COLUMN IF NOT EXISTS branch TEXT,
  ADD COLUMN IF NOT EXISTS automation_mode TEXT NOT NULL DEFAULT 'disabled' CHECK (automation_mode IN ('disabled','dry_run','approval_required','automatic'));

ALTER TABLE public.integration_automation_runs
  ADD COLUMN IF NOT EXISTS company_name TEXT,
  ADD COLUMN IF NOT EXISTS department TEXT,
  ADD COLUMN IF NOT EXISTS record_reference TEXT,
  ADD COLUMN IF NOT EXISTS processing_ms INTEGER;
