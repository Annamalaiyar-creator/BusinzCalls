#!/usr/bin/env bash
# 03-rotate-meta-secret.sh — Rotate META_APP_SECRET with hidden input, Meta App verification, and atomic .env.local update.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=_lib.sh
source "${SCRIPT_DIR}/_lib.sh"

parse_common_flags "$@"
init_report "03-rotate-meta-secret"

for cmd in node python3 pm2; do
  require_cmd "$cmd"
done
require_app_dir

ENV_FILE="${APP_DIR}/.env.local"
[[ -f "$ENV_FILE" ]] || die "Missing ${ENV_FILE}"

read -rsp "Enter NEW META_APP_SECRET for App ID ${META_APP_ID}: " NEW_META_SECRET
echo
[[ -n "$NEW_META_SECRET" ]] || die "META_APP_SECRET cannot be empty"
export NEW_META_SECRET

# Verify secret belongs to Meta App ID 1713593973817679 without printing it
if node - <<'EOF'
const secret = process.env.NEW_META_SECRET;
const appId = process.env.META_APP_ID || '1713593973817679';
const url = `https://graph.facebook.com/v25.0/oauth/access_token?client_id=${encodeURIComponent(appId)}&client_secret=${encodeURIComponent(secret)}&grant_type=client_credentials`;
fetch(url).then((r) => {
  if (!r.ok) process.exit(1);
  process.exit(0);
}).catch(() => process.exit(1));
EOF
then
  pass "Verified NEW_META_SECRET belongs to Meta App ID ${META_APP_ID}"
else
  unset NEW_META_SECRET
  die "NEW_META_SECRET verification failed against Meta App ID ${META_APP_ID}"
fi

if [[ "$DRY_RUN" == true ]]; then
  unset NEW_META_SECRET
  info "[dry-run] Would atomically update META_APP_SECRET in ${ENV_FILE} and restart ${PM2_APP}"
  pass "Dry-run completed"
  exit 0
fi

confirm_action "Update META_APP_SECRET in ${ENV_FILE} and restart PM2 '${PM2_APP}'?"
atomic_set_env_var "$ENV_FILE" "META_APP_SECRET" "$NEW_META_SECRET"
unset NEW_META_SECRET
pass "Atomically updated META_APP_SECRET in ${ENV_FILE}"

pm2 restart "$PM2_APP" --update-env
pass "Restarted PM2 process '${PM2_APP}' with updated environment"
pend "Remember to revoke any old WhatsApp access tokens in Meta Business Settings if previously exposed"
info "Sanitized report written to: ${REPORT_FILE}"
