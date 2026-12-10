# Read-Only Orphan Workspace Audit & Safe Cleanup Procedure (Phase M9.1)

Prior to Phase M9.1, `/signup?invite=<token>` called `POST /api/native-auth/signup`, which created an unwanted personal `accounts` row before redirecting to `/join/<token>`.

**Important:** Never automatically delete any workspace. Run the read-only audit first, verify every candidate row manually, and execute cleanup only after explicit approval.

---

## 1. Read-Only Audit Query

Run as `postgres` (or `businzcalls_migrator`) against the target database:

```sql
SELECT
  a.id AS orphan_account_id,
  a.name AS account_name,
  a.created_at,
  a.status,
  a.access_type,
  p.user_id,
  u.email AS user_email,
  (SELECT COUNT(*) FROM public.account_memberships am WHERE am.user_id = p.user_id AND am.account_id <> a.id AND am.is_active = true) AS other_active_memberships,
  (SELECT COUNT(*) FROM public.user_sessions s WHERE s.account_id = a.id AND s.revoked_at IS NULL AND s.expires_at > now()) AS active_sessions,
  (SELECT COUNT(*) FROM public.company_subscriptions cs WHERE cs.account_id = a.id) AS subscriptions_count,
  (SELECT COUNT(*) FROM public.company_plan_assignments cpa WHERE cpa.account_id = a.id) AS plan_assignments_count,
  (SELECT COUNT(*) FROM public.whatsapp_config wc WHERE wc.account_id = a.id) AS whatsapp_count,
  (SELECT COUNT(*) FROM public.contacts c WHERE c.account_id = a.id) AS contacts_count,
  (SELECT COUNT(*) FROM public.conversations cv WHERE cv.account_id = a.id) AS conversations_count,
  (SELECT COUNT(*) FROM public.ai_agents ag WHERE ag.account_id = a.id) AS ai_agents_count,
  (SELECT COUNT(*) FROM public.integrations ig WHERE ig.account_id = a.id) AS integrations_count,
  (SELECT COUNT(*) FROM public.stored_files sf WHERE sf.account_id = a.id) AS stored_files_count,
  (SELECT COUNT(*) FROM public.workspace_employees we WHERE we.account_id = a.id) AS employees_count
FROM public.accounts a
JOIN public.profiles p ON p.account_id = a.id
JOIN public.users u ON u.id = p.user_id
WHERE EXISTS (
  SELECT 1
  FROM public.account_memberships am
  WHERE am.user_id = p.user_id
    AND am.account_id <> a.id
    AND am.is_active = true
)
ORDER BY a.created_at DESC;
```

### Safe Candidate Criteria
A workspace is a confirmed empty orphan candidate **only when ALL of the following hold**:
1. `other_active_memberships >= 1` (the user already belongs to their intended invited company).
2. `whatsapp_count = 0`, `contacts_count = 0`, `conversations_count = 0`, `ai_agents_count = 0`, `integrations_count = 0`, `stored_files_count = 0`, `subscriptions_count = 0`, `plan_assignments_count = 0`.
3. Only 1 profile/user is attached to `orphan_account_id` (`employees_count <= 1`).

---

## 2. Separately Approved Safe Cleanup Procedure (Confirmed Empty Test Workspaces Only)

After taking a `pg_dump -Fc` backup and confirming exact UUIDs from Section 1:

```sql
BEGIN;

-- 1. Re-point the user's default profiles.account_id & account_role to their legitimate invited workspace
UPDATE public.profiles p
SET account_id = am.account_id,
    account_role = am.role,
    updated_at = now()
FROM public.account_memberships am
WHERE p.user_id = '<USER_UUID>'
  AND p.account_id = '<CONFIRMED_ORPHAN_ACCOUNT_UUID>'
  AND am.user_id = p.user_id
  AND am.account_id = '<LEGITIMATE_INVITED_ACCOUNT_UUID>'
  AND am.is_active = true;

-- 2. Revoke any lingering sessions scoped to the orphan account
UPDATE public.user_sessions
SET revoked_at = now()
WHERE account_id = '<CONFIRMED_ORPHAN_ACCOUNT_UUID>' AND revoked_at IS NULL;

-- 3. Delete ONLY if zero customer/WhatsApp/AI/CRM/file data exists
DELETE FROM public.accounts a
WHERE a.id = '<CONFIRMED_ORPHAN_ACCOUNT_UUID>'
  AND NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.account_id = a.id)
  AND NOT EXISTS (SELECT 1 FROM public.whatsapp_config wc WHERE wc.account_id = a.id)
  AND NOT EXISTS (SELECT 1 FROM public.contacts c WHERE c.account_id = a.id)
  AND NOT EXISTS (SELECT 1 FROM public.conversations cv WHERE cv.account_id = a.id)
  AND NOT EXISTS (SELECT 1 FROM public.ai_agents ag WHERE ag.account_id = a.id)
  AND NOT EXISTS (SELECT 1 FROM public.integrations ig WHERE ig.account_id = a.id)
  AND NOT EXISTS (SELECT 1 FROM public.stored_files sf WHERE sf.account_id = a.id);

COMMIT;
```
