#!/usr/bin/env bash
# 07-verify-deployment.sh — Post-deployment verification of BusinzCalls and HRMS isolation.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=_lib.sh
source "${SCRIPT_DIR}/_lib.sh"

parse_common_flags "$@"
init_report "07-verify-deployment"

for cmd in curl docker pm2 git; do
  require_cmd "$cmd"
done
require_app_dir
require_db_container

# 1. Deployed commit
DEPLOYED="$(git -C "$APP_DIR" rev-parse --short HEAD)"
info "Deployed commit: ${DEPLOYED}"

# 2. Website HTTPS health
HTTP_CODE="$(curl -s -o /dev/null -w '%{http_code}' "https://${DOMAIN}/login")"
if [[ "$HTTP_CODE" == "200" ]]; then
  pass "HTTPS https://${DOMAIN}/login returned 200"
else
  fail "HTTPS https://${DOMAIN}/login returned ${HTTP_CODE}"
fi

# 3. Webhook GET missing params (400) & POST invalid signature fail-closed (401)
GET_CODE="$(curl -s -o /dev/null -w '%{http_code}' "https://${DOMAIN}/api/whatsapp/webhook")"
[[ "$GET_CODE" == "400" ]] && pass "Webhook GET without params returned 400" || fail "Webhook GET returned ${GET_CODE}"

POST_CODE="$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "Content-Type: application/json" -H "x-hub-signature-256: sha256=0000" -d '{"entry":[]}' "https://${DOMAIN}/api/whatsapp/webhook")"
[[ "$POST_CODE" == "401" ]] && pass "Webhook POST with invalid signature failed closed (401)" || fail "Webhook POST returned ${POST_CODE}"

# 4. DB safety controls & webhook_logs table
HAS_LOGS_TBL="$(docker exec -i "$DB_CONTAINER" psql -U postgres -d postgres -At -c "SELECT to_regclass('public.whatsapp_webhook_logs') IS NOT NULL;")"
[[ "$HAS_LOGS_TBL" == "t" ]] && pass "Table public.whatsapp_webhook_logs exists" || fail "Missing public.whatsapp_webhook_logs"

SAFETY_BAD="$(docker exec -i "$DB_CONTAINER" psql -U postgres -d postgres -At -c "SELECT count(*) FROM public.whatsapp_config WHERE messaging_automation_enabled IS DISTINCT FROM false OR voice_calling_enabled IS DISTINCT FROM false OR dry_run_mode IS DISTINCT FROM true;")"
[[ "$SAFETY_BAD" == "0" ]] && pass "All whatsapp_config rows have automation=false, calling=false, dry_run=true" || fail "Non-compliant safety flags on ${SAFETY_BAD} row(s)"

# 5. PM2 & HRMS health
if pm2 jlist | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); process.exit(d.some(p=>p.name==='${PM2_APP}' && p.pm2_env?.status==='online')?0:1)"; then
  pass "PM2 '${PM2_APP}' is online"
else
  fail "PM2 '${PM2_APP}' is not online"
fi

HRMS_UP="$(docker ps --filter name=businz_hrms --format '{{.Names}}' | wc -l | tr -d ' ')"
info "BUSINZ HRMS running containers: ${HRMS_UP}"
pass "Verification complete (report: ${REPORT_FILE})"
