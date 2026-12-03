#!/usr/bin/env bash
# 06-deploy-phase1.sh — Controlled deployment of Phase 1 commit a3794cc to calls.businz.com.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=_lib.sh
source "${SCRIPT_DIR}/_lib.sh"

parse_common_flags "$@"
init_report "06-deploy-phase1"

for cmd in git docker npm pm2 python3; do
  require_cmd "$cmd"
done
require_app_dir
require_db_container

ENV_FILE="${APP_DIR}/.env.local"
MIGRATION_FILE="${APP_DIR}/supabase/migrations/066_whatsapp_foundation_controls.sql"
[[ -f "$ENV_FILE" ]] || die "Missing ${ENV_FILE}"

if [[ "$DRY_RUN" == true ]]; then
  info "[dry-run] Would set META_GRAPH_API_VERSION=v25.0, checkout ${PHASE1_COMMIT}, apply migration 066, verify safety flags, build, and restart ${PM2_APP}"
  pass "Dry-run completed"
  exit 0
fi

confirm_action "Deploy commit '${PHASE1_COMMIT}' to '${APP_DIR}', apply migration 066 to '${DB_CONTAINER}', and restart '${PM2_APP}'?"

# 1. Set META_GRAPH_API_VERSION=v25.0 atomically
atomic_set_env_var "$ENV_FILE" "META_GRAPH_API_VERSION" "v25.0"
pass "Configured META_GRAPH_API_VERSION=v25.0 in ${ENV_FILE}"

# 2. Fetch and checkout exact approved commit
cd "$APP_DIR"
git fetch origin dev
git checkout "$PHASE1_COMMIT"
ACTUAL_COMMIT="$(git rev-parse --short HEAD)"
[[ "$ACTUAL_COMMIT" == "$PHASE1_COMMIT"* ]] || die "Expected commit ${PHASE1_COMMIT}, got ${ACTUAL_COMMIT}"
pass "Checked out approved commit ${ACTUAL_COMMIT}"

# 3. Apply migration 066 transactionally
[[ -f "$MIGRATION_FILE" ]] || die "Missing migration file: ${MIGRATION_FILE}"
docker exec -i "$DB_CONTAINER" psql -U postgres -d postgres --single-transaction -v ON_ERROR_STOP=1 < "$MIGRATION_FILE"
pass "Applied migration 066_whatsapp_foundation_controls.sql transactionally"

# 4. Enforce and verify safety controls on all existing rows
docker exec -i "$DB_CONTAINER" psql -U postgres -d postgres -v ON_ERROR_STOP=1 -c "UPDATE public.whatsapp_config SET messaging_automation_enabled = false, voice_calling_enabled = false, dry_run_mode = true;"
SAFETY_BAD="$(docker exec -i "$DB_CONTAINER" psql -U postgres -d postgres -At -c "SELECT count(*) FROM public.whatsapp_config WHERE messaging_automation_enabled IS DISTINCT FROM false OR voice_calling_enabled IS DISTINCT FROM false OR dry_run_mode IS DISTINCT FROM true;")"
[[ "$SAFETY_BAD" == "0" ]] || die "Safety flag verification failed (${SAFETY_BAD} non-compliant rows)"
pass "Verified all whatsapp_config rows have messaging_automation_enabled=false, voice_calling_enabled=false, dry_run_mode=true"

# 5. Install dependencies, build, and restart ONLY businzcalls-test
npm ci
npm run build
pass "Production build succeeded"

pm2 restart "$PM2_APP" --update-env
pass "Restarted ONLY PM2 process '${PM2_APP}'"
info "Sanitized report written to: ${REPORT_FILE}"
