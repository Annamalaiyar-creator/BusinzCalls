-- Phase M9: Core-Table RLS Hardening
-- 1. Enable and FORCE ROW LEVEL SECURITY on public.messages (scoped via conversations.account_id).
-- 2. Enable FORCE ROW LEVEL SECURITY on contacts, conversations, whatsapp_config, stored_files.
-- 3. Preserve system-level webhook/status-sync compatibility (current_account_id() IS NULL)
--    and platform admin monitoring context (app.platform_admin_context = '1').

DO $$
BEGIN
  IF to_regclass('public.messages') IS NOT NULL THEN
    ALTER TABLE public.messages ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.messages FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS messages_tenant_isolation ON public.messages;
    CREATE POLICY messages_tenant_isolation ON public.messages
      USING (
        current_setting('app.platform_admin_context', true) = '1'
        OR public.current_account_id() IS NULL
        OR EXISTS (
          SELECT 1
          FROM public.conversations c
          WHERE c.id = conversation_id
            AND c.account_id = public.current_account_id()
        )
      )
      WITH CHECK (
        current_setting('app.platform_admin_context', true) = '1'
        OR public.current_account_id() IS NULL
        OR EXISTS (
          SELECT 1
          FROM public.conversations c
          WHERE c.id = conversation_id
            AND c.account_id = public.current_account_id()
        )
      );
  END IF;

  IF to_regclass('public.contacts') IS NOT NULL THEN
    ALTER TABLE public.contacts ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.contacts FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS contacts_tenant_isolation ON public.contacts;
    CREATE POLICY contacts_tenant_isolation ON public.contacts
      USING (
        current_setting('app.platform_admin_context', true) = '1'
        OR public.current_account_id() IS NULL
        OR account_id = public.current_account_id()
      )
      WITH CHECK (
        current_setting('app.platform_admin_context', true) = '1'
        OR public.current_account_id() IS NULL
        OR account_id = public.current_account_id()
      );
  END IF;

  IF to_regclass('public.conversations') IS NOT NULL THEN
    ALTER TABLE public.conversations ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.conversations FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS conversations_tenant_isolation ON public.conversations;
    CREATE POLICY conversations_tenant_isolation ON public.conversations
      USING (
        current_setting('app.platform_admin_context', true) = '1'
        OR public.current_account_id() IS NULL
        OR account_id = public.current_account_id()
      )
      WITH CHECK (
        current_setting('app.platform_admin_context', true) = '1'
        OR public.current_account_id() IS NULL
        OR account_id = public.current_account_id()
      );
  END IF;

  IF to_regclass('public.whatsapp_config') IS NOT NULL THEN
    ALTER TABLE public.whatsapp_config ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.whatsapp_config FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS whatsapp_config_tenant_isolation ON public.whatsapp_config;
    CREATE POLICY whatsapp_config_tenant_isolation ON public.whatsapp_config
      USING (
        current_setting('app.platform_admin_context', true) = '1'
        OR public.current_account_id() IS NULL
        OR account_id = public.current_account_id()
      )
      WITH CHECK (
        current_setting('app.platform_admin_context', true) = '1'
        OR public.current_account_id() IS NULL
        OR account_id = public.current_account_id()
      );
  END IF;

  IF to_regclass('public.stored_files') IS NOT NULL THEN
    ALTER TABLE public.stored_files ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.stored_files FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS stored_files_tenant_isolation ON public.stored_files;
    CREATE POLICY stored_files_tenant_isolation ON public.stored_files
      USING (
        current_setting('app.platform_admin_context', true) = '1'
        OR public.current_account_id() IS NULL
        OR account_id = public.current_account_id()
      )
      WITH CHECK (
        current_setting('app.platform_admin_context', true) = '1'
        OR public.current_account_id() IS NULL
        OR account_id = public.current_account_id()
      );
  END IF;
END $$;
