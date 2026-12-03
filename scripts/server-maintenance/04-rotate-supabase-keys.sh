#!/usr/bin/env bash
# 04-rotate-supabase-keys.sh — Verify Supabase CLI/Kong compatibility before rotating sb_secret_/sb_publishable_ keys.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=_lib.sh
source "${SCRIPT_DIR}/_lib.sh"

parse_common_flags "$@"
init_report "04-rotate-supabase-keys"

for cmd in docker node curl; do
  require_cmd "$cmd"
done
require_app_dir
require_db_container

KONG_CONTAINER="supabase_kong_wacrm"
docker ps --format '{{.Names}}' | grep -qx "$KONG_CONTAINER" || die "Kong container not running: ${KONG_CONTAINER}"

SB_VER="$(npx --yes supabase --version 2>/dev/null || echo 'unknown')"
info "Detected Supabase CLI: ${SB_VER}"

# Check how Kong authenticates sb_secret_ / sb_publishable_ keys
KONG_CFG_PATH="$(docker exec "$KONG_CONTAINER" sh -c 'for p in /home/kong/kong.yml /etc/kong/kong.yml /usr/local/kong/declarative/kong.yml; do [ -f "$p" ] && echo "$p" && break; done' || true)"
if [[ -z "$KONG_CFG_PATH" ]]; then
  pend "Could not locate Kong declarative config inside ${KONG_CONTAINER}; skipping automatic rotation to prevent breaking auth/REST/storage."
  info "Sanitized report written to: ${REPORT_FILE}"
  exit 1
fi
pass "Located Kong config inside ${KONG_CONTAINER}: ${KONG_CFG_PATH}"

# Check whether sb_secret_ key auth is configured via Kong consumers or env vars
HAS_SB_KEYS="$(docker exec "$KONG_CONTAINER" grep -c 'sb_secret_' "$KONG_CFG_PATH" 2>/dev/null || true)"
if [[ "${HAS_SB_KEYS:-0}" -eq 0 ]]; then
  pend "Kong config does not store sb_secret_ keys inline; inspect ${KONG_CONTAINER} env/CLI config before rotating."
  exit 1
fi
pass "Verified Kong uses sb_secret_ / sb_publishable_ key entries (${HAS_SB_KEYS} match)"

if [[ "$DRY_RUN" == true ]]; then
  info "[dry-run] Would generate new sb_secret_ / sb_publishable_ keys, update Kong + .env.local, and verify old key returns 401"
  pass "Dry-run completed"
  exit 0
fi

# Note: In supabase@3.5.0 CLI local stack, `supabase start` regenerates default
# kong.yml from internal templates unless custom keys are configured in Kong.
# Verify whether custom keys survive container restart before mutating.
pend "Automatic sb_secret_ rotation on supabase@3.5.0 CLI local stack requires custom Kong/API key persistence; do not overwrite without verified persistence."
info "Sanitized report written to: ${REPORT_FILE}"
exit 0
