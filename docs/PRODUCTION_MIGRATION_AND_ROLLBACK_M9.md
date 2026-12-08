# BusinzCalls Production Migration & Rollback Runbook (Phase L6 → Phase M9)

**Target Release:** `feat/phase-m9-production-hardening` (includes Phases M1–M6, M8, M9; migrations `0021`–`0028`).  
**Current Production Baseline:** Phase L6 (`5d8e482`, migrations `0001`–`0020`).  
**M7 Payment Gateway:** Intentionally deferred.

---

## 1. Pre-Flight Backups (Mandatory Before Any Production Change)

1. **PostgreSQL Full Backup (Custom + Schema):**
   ```bash
   BACKUP_DIR="/var/backups/businzcalls/$(date -u +%Y%m%dT%H%M%SZ)"
   mkdir -p "$BACKUP_DIR"
   chmod 700 "$BACKUP_DIR"
   pg_dump -Fc -f "$BACKUP_DIR/businzcalls_pre_m9.dump" "$MIGRATOR_DATABASE_URL"
   pg_dump --schema-only -f "$BACKUP_DIR/businzcalls_pre_m9_schema.sql" "$MIGRATOR_DATABASE_URL"
   sha256sum "$BACKUP_DIR/businzcalls_pre_m9.dump" > "$BACKUP_DIR/SHA256SUMS"
   ```
2. **Persistent Media Backup (`STORAGE_ROOT`):**
   ```bash
   tar -czf "$BACKUP_DIR/storage_pre_m9.tar.gz" -C "${STORAGE_ROOT:-/var/lib/businzcalls/storage}" .
   ```
3. **Environment & PM2 Snapshot:**
   ```bash
   cp /var/www/businzcalls/.env.production "$BACKUP_DIR/env.production.bak"
   chmod 600 "$BACKUP_DIR/env.production.bak"
   pm2 save
   cp ~/.pm2/dump.pm2 "$BACKUP_DIR/pm2.dump.bak"
   ```

---

## 2. Secret Hardening & Environment Migration Procedure

1. **Preserve `ENCRYPTION_KEY`:** Keep the existing `ENCRYPTION_KEY` unchanged so all existing encrypted Meta tokens, BSP credentials, AI keys, and CRM integration credentials remain decryptable.
2. **Generate Distinct Signing Secrets** (never print secrets to logs):
   - Generate `AUTH_SESSION_SECRET` (`openssl rand -hex 32`)
   - Generate `ADMIN_SESSION_SECRET` (`openssl rand -hex 32`)
   - Verify `AUTH_SESSION_SECRET != ENCRYPTION_KEY`, `ADMIN_SESSION_SECRET != ENCRYPTION_KEY`, and `ADMIN_SESSION_SECRET != AUTH_SESSION_SECRET`.
3. **Impact:** Rotating/separating `AUTH_SESSION_SECRET` invalidates existing browser `bc_session` cookies; workspace users will re-authenticate cleanly on next request without data loss.

---

## 3. Migration Execution Plan (`0021`–`0028`)

1. Run migrations using `businzcalls_migrator` (`NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`) via `npm run migrate` (or `npx tsx scripts/migrate.ts`).
2. Verify all 28 migrations (`0001`–`0028`) are recorded in `schema_migrations`.
3. **Data Preservation Verification:**
   - Confirm VRM Structures company (`accounts.status = 'active'`, `access_type = 'paid'`) is active with zero unintended trial/expiry restrictions.
   - Confirm `whatsapp_config` rows (`is_active = true`, `status = 'connected'`) and `stored_files` counts match pre-migration counts.
   - Confirm `account_memberships` and `workspace_employees` backfills preserve `owner`/`admin`/`agent` roles.

---

## 4. Build, PM2 Cutover & Health Checks

1. `npm ci --omit=dev` (or full install + `npx next build --webpack`)
2. Apply Nginx config from `ops/nginx/businzcalls-staging.conf` (adapted for `calls.businz.com` after staging sign-off) and run `nginx -t && systemctl reload nginx`.
3. `pm2 reload businzcalls --update-env`
4. **Verification Checks:**
   - `GET /api/health/db` returns `200 { ok: true, db: "postgresql" }`.
   - Super Admin login + TOTP MFA enrollment on `/admin/login`.
   - Existing VRM workspace login, inbox read, and webhook health check.

---

## 5. Rollback Decision Criteria & Procedure

Trigger immediate rollback if any of the following occur within 15 minutes of cutover:
- `/api/health/db` fails or returns non-200.
- Existing VRM WhatsApp webhook ingestion or outbound send fails due to DB/RLS/encryption error.
- Unhandled 500 error rate spikes on `/inbox` or `/api/whatsapp/*`.

**Rollback Steps:**
1. Restore PM2 app checkout to Phase L6 commit `5d8e482` and restore `$BACKUP_DIR/env.production.bak`.
2. Rebuild (`npx next build --webpack`) and `pm2 reload businzcalls --update-env`.
3. If schema rollback is required, restore `$BACKUP_DIR/businzcalls_pre_m9.dump` with `pg_restore --clean --if-exists`.
