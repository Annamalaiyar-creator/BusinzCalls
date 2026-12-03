#!/usr/bin/env bash
# 04-rotate-supabase-keys.sh — Rotate sb_secret_ / sb_publishable_ keys in Kong + .env.local
# with isolated Kong verification, gateway rejection checks, and safe rollback backup.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=_lib.sh
source "${SCRIPT_DIR}/_lib.sh"

parse_common_flags "$@"
init_report "04-rotate-supabase-keys"

for cmd in docker node npm pm2 curl python3; do
  require_cmd "$cmd"
done
require_app_dir
require_db_container

KONG_CONTAINER="supabase_kong_wacrm"
ENV_FILE="${APP_DIR}/.env.local"
[[ -f "$ENV_FILE" ]] || die "Missing ${ENV_FILE}"
docker ps --format '{{.Names}}' | grep -qx "$KONG_CONTAINER" || die "Kong container not running: ${KONG_CONTAINER}"

SB_VER="$(npx --yes supabase --version 2>/dev/null || echo 'unknown')"
info "Supabase CLI version: ${SB_VER}"

KONG_CFG_PATH="$(docker exec "$KONG_CONTAINER" sh -c 'for p in /home/kong/kong.yml /etc/kong/kong.yml /usr/local/kong/declarative/kong.yml; do [ -f "$p" ] && echo "$p" && break; done')" || die "Failed to inspect Kong config path in ${KONG_CONTAINER}"
[[ -n "$KONG_CFG_PATH" ]] || die "Could not locate Kong declarative config inside ${KONG_CONTAINER}"
pass "Located Kong config inside ${KONG_CONTAINER}: ${KONG_CFG_PATH}"

OLD_SECRET="$(grep -E '^SUPABASE_SERVICE_ROLE_KEY=' "$ENV_FILE" | head -n1 | cut -d= -f2- || true)"
OLD_PUB="$(grep -E '^NEXT_PUBLIC_SUPABASE_ANON_KEY=' "$ENV_FILE" | head -n1 | cut -d= -f2- || true)"
[[ -n "$OLD_SECRET" && -n "$OLD_PUB" ]] || die "Missing SUPABASE_SERVICE_ROLE_KEY or NEXT_PUBLIC_SUPABASE_ANON_KEY in ${ENV_FILE}"

# Inspect Kong mount persistence
KONG_MOUNTS="$(docker inspect --format '{{range .Mounts}}{{.Source}}->{{.Destination}} {{end}}' "$KONG_CONTAINER")" || die "Failed to inspect mounts on ${KONG_CONTAINER}"
info "Kong mounts: ${KONG_MOUNTS:-none}"

BACKUP_DIR="/root/businzcalls-backups"
[[ -w /root ]] || BACKUP_DIR="/tmp/businzcalls-backups"
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

TS="$(date -u +%Y%m%d_%H%M%S)"
KONG_BAK="${BACKUP_DIR}/kong_${TS}.yml"
KONG_NEW="${BACKUP_DIR}/kong_new_${TS}.yml"
ENV_BAK="${BACKUP_DIR}/env_sb_${TS}.env"
KEYS_STAGE="${BACKUP_DIR}/supabase_keys_${TS}.env"
TEST_KONG="businzcalls_kong_rot_test_${TS}"

cleanup_kong_test() {
  docker rm -f "$TEST_KONG" >/dev/null 2>&1 || true
}
trap cleanup_kong_test EXIT

docker cp "${KONG_CONTAINER}:${KONG_CFG_PATH}" "$KONG_BAK" || die "Failed to copy ${KONG_CFG_PATH} from ${KONG_CONTAINER}"
chmod 600 "$KONG_BAK"
pass "Backed up Kong config to ${KONG_BAK}"

# Count key references locally on the host copy (avoids missing binaries in Kong container)
COUNTS="$(OLD_SECRET="$OLD_SECRET" OLD_PUB="$OLD_PUB" KONG_BAK="$KONG_BAK" python3 - <<'PY'
import os, pathlib
cfg = pathlib.Path(os.environ['KONG_BAK']).read_text()
print(f"{cfg.count(os.environ['OLD_SECRET'])} {cfg.count(os.environ['OLD_PUB'])}")
PY
)" || die "Failed to inspect backed-up Kong config"

read -r SECRET_MATCHES PUB_MATCHES <<< "$COUNTS"
[[ "${SECRET_MATCHES:-}" =~ ^[0-9]+$ && "${PUB_MATCHES:-}" =~ ^[0-9]+$ ]] || die "Invalid key match count output"
[[ "$SECRET_MATCHES" -gt 0 && "$PUB_MATCHES" -gt 0 ]] || die "Active .env.local keys not found in ${KONG_CFG_PATH} (secret=${SECRET_MATCHES}, pub=${PUB_MATCHES})"
pass "Verified Kong config references active keys (secret_refs=${SECRET_MATCHES}, pub_refs=${PUB_MATCHES})"

# Generate replacement sb_secret_ and sb_publishable_ keys (never printed)
node - <<EOF
const crypto = require('crypto');
const fs = require('fs');
const newSecret = 'sb_secret_' + crypto.randomBytes(24).toString('base64url');
const newPub = 'sb_publishable_' + crypto.randomBytes(24).toString('base64url');
fs.writeFileSync('${KEYS_STAGE}',
  'SUPABASE_SERVICE_ROLE_KEY=' + newSecret + '\nNEXT_PUBLIC_SUPABASE_ANON_KEY=' + newPub + '\n',
  { mode: 0o600 }
);
EOF
pass "Generated replacement sb_secret_ and sb_publishable_ keys in ${KEYS_STAGE}"

# Build updated kong.yml replacing old keys with new keys
OLD_SECRET="$OLD_SECRET" OLD_PUB="$OLD_PUB" KEYS_STAGE="$KEYS_STAGE" KONG_BAK="$KONG_BAK" KONG_NEW="$KONG_NEW" python3 - <<'PY'
import os, pathlib
keys = dict(line.split('=', 1) for line in pathlib.Path(os.environ['KEYS_STAGE']).read_text().splitlines() if '=' in line)
cfg = pathlib.Path(os.environ['KONG_BAK']).read_text()
old_s, old_p = os.environ['OLD_SECRET'], os.environ['OLD_PUB']
new_s, new_p = keys['SUPABASE_SERVICE_ROLE_KEY'], keys['NEXT_PUBLIC_SUPABASE_ANON_KEY']
assert old_s in cfg and old_p in cfg, 'Old keys missing from Kong config'
updated = cfg.replace(old_s, new_s).replace(old_p, new_p)
out = pathlib.Path(os.environ['KONG_NEW'])
out.write_text(updated)
os.chmod(out, 0o600)
PY
pass "Prepared updated Kong config in ${KONG_NEW}"

# Isolated Kong container validation (no published ports, validates syntax & reload)
KONG_IMG="$(docker inspect --format '{{.Config.Image}}' "$KONG_CONTAINER")" || die "Failed to inspect Kong image"
docker run -d --name "$TEST_KONG" --network none -e KONG_DATABASE=off -e KONG_DECLARATIVE_CONFIG="$KONG_CFG_PATH" "$KONG_IMG" >/dev/null || die "Failed to start isolated Kong container"
docker cp "$KONG_NEW" "${TEST_KONG}:${KONG_CFG_PATH}" || die "Failed to copy config into isolated Kong container"
if docker exec "$TEST_KONG" kong config parse "$KONG_CFG_PATH" >/dev/null 2>&1; then
  pass "Isolated Kong container validated updated declarative config (${KONG_IMG})"
else
  die "Isolated Kong config validation failed"
fi
docker rm -f "$TEST_KONG" >/dev/null 2>&1 || true

if [[ "$DRY_RUN" == true ]]; then
  rm -f "$KONG_NEW" "$KEYS_STAGE"
  info "[dry-run] Isolated Kong validation passed; no production containers or .env.local modified"
  pass "Dry-run completed"
  exit 0
fi

confirm_action "Rotate sb_secret_/sb_publishable_ in '${KONG_CONTAINER}', update '${ENV_FILE}', rebuild '${APP_DIR}', and restart ONLY '${PM2_APP}'?"

cp "$ENV_FILE" "$ENV_BAK"
chmod 600 "$ENV_BAK"

# Apply updated kong.yml to production Kong and hot-reload (no container recreation)
docker cp "$KONG_NEW" "${KONG_CONTAINER}:${KONG_CFG_PATH}"
docker exec "$KONG_CONTAINER" kong reload || die "Kong reload failed (restore ${KONG_BAK})"
pass "Reloaded ${KONG_CONTAINER} with rotated API keys"

# Save persistent reapply script in case `supabase stop && supabase start` regenerates kong.yml
REAPPLY_SCRIPT="${BACKUP_DIR}/reapply-kong-keys.sh"
cat > "$REAPPLY_SCRIPT" <<EOF
#!/usr/bin/env bash
set -euo pipefail
docker cp "${KONG_NEW}" "${KONG_CONTAINER}:${KONG_CFG_PATH}"
docker exec "${KONG_CONTAINER}" kong reload
EOF
chmod 700 "$REAPPLY_SCRIPT"
info "Persistence note: Kong changes persist across container/VPS restarts; if you ever run 'supabase stop && supabase start', re-run ${REAPPLY_SCRIPT}"

# Atomically update .env.local
NEW_SECRET="$(grep '^SUPABASE_SERVICE_ROLE_KEY=' "$KEYS_STAGE" | cut -d= -f2-)"
NEW_PUB="$(grep '^NEXT_PUBLIC_SUPABASE_ANON_KEY=' "$KEYS_STAGE" | cut -d= -f2-)"
atomic_set_env_var "$ENV_FILE" "SUPABASE_SERVICE_ROLE_KEY" "$NEW_SECRET"
atomic_set_env_var "$ENV_FILE" "NEXT_PUBLIC_SUPABASE_ANON_KEY" "$NEW_PUB"
pass "Atomically updated SUPABASE_SERVICE_ROLE_KEY and NEXT_PUBLIC_SUPABASE_ANON_KEY in ${ENV_FILE}"

# Rebuild Next.js (inlines NEXT_PUBLIC_SUPABASE_ANON_KEY) and restart ONLY businzcalls-test
cd "$APP_DIR"
npm run build
pm2 restart "$PM2_APP" --update-env
pass "Rebuilt and restarted ONLY PM2 '${PM2_APP}'"

# Verify OLD keys are rejected (401) and NEW keys work on local gateway + public /sb
LOCAL_OLD_CODE="$(curl -s -o /dev/null -w '%{http_code}' -H "apikey: ${OLD_SECRET}" -H "Authorization: Bearer ${OLD_SECRET}" "http://127.0.0.1:54321/rest/v1/")"
[[ "$LOCAL_OLD_CODE" == "401" || "$LOCAL_OLD_CODE" == "403" ]] || die "Old secret key still accepted locally (HTTP ${LOCAL_OLD_CODE})"
pass "Old service key rejected on local gateway (HTTP ${LOCAL_OLD_CODE})"

PUB_OLD_CODE="$(curl -s -o /dev/null -w '%{http_code}' -H "apikey: ${OLD_SECRET}" -H "Authorization: Bearer ${OLD_SECRET}" "https://${DOMAIN}/sb/rest/v1/")"
[[ "$PUB_OLD_CODE" == "401" || "$PUB_OLD_CODE" == "403" ]] || die "Old service key still accepted on https://${DOMAIN}/sb (HTTP ${PUB_OLD_CODE})"
pass "Old service key rejected on https://${DOMAIN}/sb (HTTP ${PUB_OLD_CODE})"

for path in "/rest/v1/" "/auth/v1/settings" "/storage/v1/bucket"; do
  CODE="$(curl -s -o /dev/null -w '%{http_code}' -H "apikey: ${NEW_SECRET}" -H "Authorization: Bearer ${NEW_SECRET}" "http://127.0.0.1:54321${path}")"
  [[ "$CODE" == "200" ]] || die "New service key failed on ${path} (HTTP ${CODE})"
  pass "New service key verified on ${path} (HTTP ${CODE})"
done

unset OLD_SECRET OLD_PUB NEW_SECRET NEW_PUB
info "Rollback backups: Kong=${KONG_BAK} Env=${ENV_BAK}"
info "Sanitized report written to: ${REPORT_FILE}"
