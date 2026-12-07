-- Corrective Migration 0020: Standardize RLS tenant policies from 0014-0016
-- to use public.current_account_id() (app.account_id) and ensure runtime grants
-- for businzcalls_app on all Phase L1-L4 & M tables.

DO $$
DECLARE
  v_table TEXT;
  v_tables TEXT[] := ARRAY[
    'conversation_sales_context',
    'lead_automation_settings',
    'conversation_crm_leads',
    'quotation_automation_settings',
    'conversation_crm_quotations',
    'integration_automation_rules',
    'integration_automation_runs'
  ];
BEGIN
  FOREACH v_table IN ARRAY v_tables
  LOOP
    IF to_regclass(format('public.%I', v_table)) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', v_table);
      EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', v_table);
      EXECUTE format('DROP POLICY IF EXISTS account_isolation ON public.%I', v_table);
      EXECUTE format(
        'CREATE POLICY account_isolation ON public.%I
           USING (account_id = public.current_account_id())
           WITH CHECK (account_id = public.current_account_id())',
        v_table
      );
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_app') THEN
        EXECUTE format(
          'GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO businzcalls_app',
          v_table
        );
      END IF;
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_app') THEN
    IF to_regclass('public.ai_request_queue') IS NOT NULL THEN
      GRANT SELECT, INSERT, UPDATE, DELETE ON public.ai_request_queue TO businzcalls_app;
    END IF;
    IF to_regclass('public.ai_provider_quota_windows') IS NOT NULL THEN
      GRANT SELECT, INSERT, UPDATE, DELETE ON public.ai_provider_quota_windows TO businzcalls_app;
    END IF;
    IF to_regclass('public.workspace_employees') IS NOT NULL THEN
      GRANT SELECT, INSERT, UPDATE, DELETE ON public.workspace_employees TO businzcalls_app;
    END IF;
    IF to_regclass('public.conversation_takeover_events') IS NOT NULL THEN
      GRANT SELECT, INSERT, UPDATE, DELETE ON public.conversation_takeover_events TO businzcalls_app;
    END IF;
  END IF;
END $$;
