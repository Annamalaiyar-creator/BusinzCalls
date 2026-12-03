#!/usr/bin/env bash
# 04-rotate-supabase-keys.sh — Rotate sb_secret_ / sb_publishable_ keys in Kong + .env.local
# with isolated Kong plugin/auth validation, sanitized diagnostics, and systemd persistence.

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

KONG_MOUNTS="$(docker inspect --format '{{range .Mounts}}{{.Source}}->{{.Destination}} {{end}}' "$KONG_CONTAINER")" || die "Failed to inspect mounts on ${KONG_CONTAINER}"
info "Kong mounts: ${KONG_MOUNTS:-none}"

BACKUP_DIR="/root/businzcalls-backups"
[[ -w /root ]] || BACKUP_DIR="/tmp/businzcalls-backups"
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

TS="$(date -u +%Y%m%d_%H%M%S)"
KONG_BAK="${BACKUP_DIR}/kong_${TS}.yml"
KONG_NEW="${BACKUP_DIR}/kong_new_${TS}.yml"
KONG_ENV_FILE="${BACKUP_DIR}/kong_test_env_${TS}.env"
TEST_SSL_CRT="${BACKUP_DIR}/kong_test_${TS}.crt"
TEST_SSL_KEY="${BACKUP_DIR}/kong_test_${TS}.key"
ENV_BAK="${BACKUP_DIR}/env_sb_${TS}.env"
KEYS_STAGE="${BACKUP_DIR}/supabase_keys_${TS}.env"
TEST_KONG="businzcalls_kong_rot_test_${TS}"

sanitize_output() {
  sed -E 's/sb_secret_[A-Za-z0-9_-]+/sb_secret_[REDACTED]/g; s/sb_publishable_[A-Za-z0-9_-]+/sb_publishable_[REDACTED]/g; s/eyJ[A-Za-z0-9._-]+/[JWT_REDACTED]/g'
}

cleanup_kong_test() {
  docker rm -f "$TEST_KONG" >/dev/null 2>&1 || true
  rm -f "$KONG_ENV_FILE" "$TEST_SSL_CRT" "$TEST_SSL_KEY"
  if [[ "$DRY_RUN" == true ]]; then
    rm -f "$KONG_NEW" "$KEYS_STAGE"
  fi
}
trap cleanup_kong_test EXIT

docker cp "${KONG_CONTAINER}:${KONG_CFG_PATH}" "$KONG_BAK" || die "Failed to copy ${KONG_CFG_PATH} from ${KONG_CONTAINER}"
chmod 600 "$KONG_BAK"
pass "Backed up Kong config to ${KONG_BAK}"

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
pass "Generated replacement sb_secret_ and sb_publishable_ keys"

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
os.chmod(out, 0o644)  # BACKUP_DIR is 0700; 0644 allows non-root 'kong' user inside container to read
PY
pass "Prepared updated Kong config"

# Extract production Kong env vars (KONG_PLUGINS, KONG_DNS_ORDER, etc.) into temp env file
docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$KONG_CONTAINER" | \
  grep -E '^(KONG_|LUA_|PATH=)' > "$KONG_ENV_FILE" || true
chmod 600 "$KONG_ENV_FILE"
info "Extracted $(wc -l < "$KONG_ENV_FILE" | tr -d ' ') Kong runtime env var(s) for isolated test"

# Generate temporary self-signed SSL cert/key on host for isolated Kong test
require_cmd openssl
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$TEST_SSL_KEY" -out "$TEST_SSL_CRT" -days 1 -subj "/CN=localhost" >/dev/null 2>&1 || die "Failed to generate temporary test SSL certificate"
chmod 644 "$TEST_SSL_KEY" "$TEST_SSL_CRT"

# Extract all SSL cert/key paths referenced in Kong env or kong.yml
SSL_PATHS="$(KONG_ENV_FILE="$KONG_ENV_FILE" KONG_NEW="$KONG_NEW" python3 -c "
import os, pathlib, re
text = pathlib.Path(os.environ['KONG_ENV_FILE']).read_text() + '\n' + pathlib.Path(os.environ['KONG_NEW']).read_text()
certs = set(re.findall(r'(/[^\s\"\\x27:,]+\.(?:crt|pem))', text))
keys = set(re.findall(r'(/[^\s\"\\x27:,]+\.key)', text))
certs.add('/home/kong/localhost.crt')
keys.add('/home/kong/localhost.key')
for c in sorted(certs):
    print('CRT:' + c)
for k in sorted(keys):
    print('KEY:' + k)
")"

# Map all upstream service hostnames in kong.yml to 127.0.0.1 so Nginx/Kong
# resolves them cleanly inside --network none without touching live containers.
ADD_HOSTS="$(KONG_NEW="$KONG_NEW" python3 -c "
import os, pathlib, re
cfg = pathlib.Path(os.environ['KONG_NEW']).read_text()
hosts = sorted(set(re.findall(r'https?://([a-zA-Z0-9_-]+)(?::\d+)?', cfg)))
for h in hosts:
    if h not in ('localhost', '127.0.0.1'):
        print('--add-host=' + h + ':127.0.0.1')
")"

# Pick a free loopback-only port on 127.0.0.1 (never public) for host curl auth test
TEST_PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()')"

# Create isolated Kong container BEFORE starting so all SSL & config files are in place at boot
KONG_IMG="$(docker inspect --format '{{.Config.Image}}' "$KONG_CONTAINER")" || die "Failed to inspect Kong image"
# shellcheck disable=SC2086
docker create --name "$TEST_KONG" -p "127.0.0.1:${TEST_PORT}:8000" $ADD_HOSTS --env-file "$KONG_ENV_FILE" \
  -e KONG_DATABASE=off -e "KONG_DECLARATIVE_CONFIG=${KONG_CFG_PATH}" \
  "$KONG_IMG" >/dev/null || die "Failed to create isolated Kong container"

while IFS= read -r item; do
  kind="${item%%:*}"
  dest="${item#*:}"
  if [[ "$kind" == "CRT" ]]; then
    docker cp "$TEST_SSL_CRT" "${TEST_KONG}:${dest}" || die "Failed to copy test cert to ${dest}"
  elif [[ "$kind" == "KEY" ]]; then
    docker cp "$TEST_SSL_KEY" "${TEST_KONG}:${dest}" || die "Failed to copy test key to ${dest}"
  fi
done <<< "$SSL_PATHS"

docker cp "$KONG_NEW" "${TEST_KONG}:${KONG_CFG_PATH}" || die "Failed to copy config into isolated Kong container"

docker start "$TEST_KONG" >/dev/null || die "Failed to start isolated Kong container"

# Wait up to 20s for isolated Kong to finish booting; surface sanitized logs if it exits
KONG_READY=false
for _ in $(seq 1 20); do
  if ! docker ps --format '{{.Names}}' | grep -qx "$TEST_KONG"; then
    break
  fi
  if docker exec "$TEST_KONG" kong health >/dev/null 2>&1; then
    KONG_READY=true
    break
  fi
  sleep 1
done

if [[ "$KONG_READY" != true ]]; then
  docker logs "$TEST_KONG" 2>&1 | sanitize_output | tail -n 25 | while IFS= read -r l; do info "kong log: $l"; done
  die "Isolated Kong container failed to stay running (see sanitized logs above)"
fi

PARSE_OUT=""
if PARSE_OUT="$(docker exec "$TEST_KONG" kong config parse "$KONG_CFG_PATH" 2>&1)"; then
  pass "Isolated Kong container validated declarative config (${KONG_IMG})"
else
  printf '%s\n' "$PARSE_OUT" | sanitize_output | head -n 20 | while IFS= read -r l; do info "kong parse: $l"; done
  die "Isolated Kong config validation failed (see sanitized diagnostics above)"
fi

# Verify replacement key auth vs old key rejection via loopback-only port
NEW_SECRET_TEST="$(grep '^SUPABASE_SERVICE_ROLE_KEY=' "$KEYS_STAGE" | cut -d= -f2-)"
ISO_OLD_CODE="$(curl -s -o /dev/null -w '%{http_code}' -H "apikey: ${OLD_SECRET}" -H "Authorization: Bearer ${OLD_SECRET}" "http://127.0.0.1:${TEST_PORT}/rest/v1/" || true)"
ISO_NEW_CODE="$(curl -s -o /dev/null -w '%{http_code}' -H "apikey: ${NEW_SECRET_TEST}" -H "Authorization: Bearer ${NEW_SECRET_TEST}" "http://127.0.0.1:${TEST_PORT}/rest/v1/" || true)"
unset NEW_SECRET_TEST

# In isolated --network none container, auth passes Kong and hits upstream 502/503/500 (not 401/403); old key must be 401/403
if [[ "$ISO_OLD_CODE" == "401" || "$ISO_OLD_CODE" == "403" ]]; then
  pass "Isolated Kong rejected old service key (HTTP ${ISO_OLD_CODE})"
else
  die "Isolated Kong did not reject old service key (HTTP ${ISO_OLD_CODE})"
fi
if [[ "$ISO_NEW_CODE" != "401" && "$ISO_NEW_CODE" != "403" && -n "$ISO_NEW_CODE" && "$ISO_NEW_CODE" != "000" ]]; then
  pass "Isolated Kong authenticated new service key (HTTP ${ISO_NEW_CODE}, upstream unreachable in --network none as expected)"
else
  die "Isolated Kong rejected or failed new service key (HTTP ${ISO_NEW_CODE})"
fi

docker rm -f "$TEST_KONG" >/dev/null 2>&1 || true

if [[ "$DRY_RUN" == true ]]; then
  info "[dry-run] Isolated Kong validation & auth test passed; no production services or .env.local modified"
  pass "Dry-run completed"
  exit 0
fi

confirm_action "Rotate sb_secret_/sb_publishable_ in '${KONG_CONTAINER}', install systemd persistence, update '${ENV_FILE}', rebuild '${APP_DIR}', and restart ONLY '${PM2_APP}'?"

cp "$ENV_FILE" "$ENV_BAK"
chmod 600 "$ENV_BAK"

# Persist active rotated kong.yml in /etc/businzcalls/ and enforce via systemd timer/service
mkdir -p /etc/businzcalls
chmod 700 /etc/businzcalls
cp "$KONG_NEW" /etc/businzcalls/kong.yml
chmod 644 /etc/businzcalls/kong.yml

cat > /etc/businzcalls/enforce-kong-keys.sh <<EOF
#!/usr/bin/env bash
set -euo pipefail
TARGET="/etc/businzcalls/kong.yml"
[ -f "\$TARGET" ] || exit 0
docker ps --format '{{.Names}}' | grep -qx "${KONG_CONTAINER}" || exit 0
WANT_SHA="\$(sha256sum "\$TARGET" | awk '{print \$1}')"
HAVE_SHA="\$(docker exec "${KONG_CONTAINER}" sha256sum "${KONG_CFG_PATH}" 2>/dev/null | awk '{print \$1}' || true)"
if [ "\$WANT_SHA" != "\$HAVE_SHA" ]; then
  docker cp "\$TARGET" "${KONG_CONTAINER}:${KONG_CFG_PATH}"
  docker exec "${KONG_CONTAINER}" kong reload >/dev/null
fi
EOF
chmod 700 /etc/businzcalls/enforce-kong-keys.sh

docker cp /etc/businzcalls/kong.yml "${KONG_CONTAINER}:${KONG_CFG_PATH}"
docker exec "$KONG_CONTAINER" kong reload || die "Kong reload failed (restore ${KONG_BAK})"
pass "Reloaded ${KONG_CONTAINER} with rotated API keys"

if command -v systemctl >/dev/null 2>&1; then
  cat > /etc/systemd/system/businzcalls-kong-keys.service <<'EOF'
[Unit]
Description=Enforce rotated BusinzCalls Supabase Kong API keys
After=docker.service
Requires=docker.service

[Service]
Type=oneshot
ExecStart=/etc/businzcalls/enforce-kong-keys.sh
EOF

  cat > /etc/systemd/system/businzcalls-kong-keys.timer <<'EOF'
[Unit]
Description=Periodically verify rotated BusinzCalls Kong API keys

[Timer]
OnBootSec=15s
OnUnitActiveSec=60s

[Install]
WantedBy=timers.target
EOF

  systemctl daemon-reload
  systemctl enable --now businzcalls-kong-keys.timer
  pass "Installed and enabled systemd persistence (businzcalls-kong-keys.timer)"
else
  pend "systemctl not available; re-run /etc/businzcalls/enforce-kong-keys.sh after container recreation"
fi

# Atomically update .env.local
NEW_SECRET="$(grep '^SUPABASE_SERVICE_ROLE_KEY=' "$KEYS_STAGE" | cut -d= -f2-)"
NEW_PUB="$(grep '^NEXT_PUBLIC_SUPABASE_ANON_KEY=' "$KEYS_STAGE" | cut -d= -f2-)"
atomic_set_env_var "$ENV_FILE" "SUPABASE_SERVICE_ROLE_KEY" "$NEW_SECRET"
atomic_set_env_var "$ENV_FILE" "NEXT_PUBLIC_SUPABASE_ANON_KEY" "$NEW_PUB"
rm -f "$KEYS_STAGE" "$KONG_NEW"
pass "Atomically updated SUPABASE_SERVICE_ROLE_KEY and NEXT_PUBLIC_SUPABASE_ANON_KEY in ${ENV_FILE}"

# Rebuild Next.js (inlines NEXT_PUBLIC_SUPABASE_ANON_KEY) and restart ONLY businzcalls-test
cd "$APP_DIR"
npm run build
pm2 restart "$PM2_APP" --update-env
pass "Rebuilt and restarted ONLY PM2 '${PM2_APP}'"

# Verify OLD keys are rejected (401/403) and NEW keys work on local gateway + public /sb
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
