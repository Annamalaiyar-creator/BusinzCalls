-- Phase M2: Configurable Manager Scope & Conversation Takeover Fencing
-- Additive, idempotent migration.

ALTER TABLE public.workspace_employees
  ADD COLUMN IF NOT EXISTS department TEXT,
  ADD COLUMN IF NOT EXISTS branch TEXT,
  ADD COLUMN IF NOT EXISTS managed_employee_ids UUID[] NOT NULL DEFAULT ARRAY[]::uuid[];

ALTER TABLE public.whatsapp_config
  ADD COLUMN IF NOT EXISTS department TEXT,
  ADD COLUMN IF NOT EXISTS branch TEXT;

ALTER TABLE public.conversations
  ADD COLUMN IF NOT EXISTS takeover_fence_version INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_ai_resumed_at TIMESTAMPTZ NULL;
