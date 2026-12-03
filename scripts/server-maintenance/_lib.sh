#!/usr/bin/env bash
# Shared helper library for BusinzCalls server maintenance scripts.
# Never prints secrets or sensitive customer data.

set -euo pipefail
umask 077

APP_DIR="${APP_DIR:-/var/www/businzcalls-test}"
PM2_APP="${PM2_APP:-businzcalls-test}"
DB_CONTAINER="${DB_CONTAINER:-supabase_db_wacrm}"
DOMAIN="${DOMAIN:-calls.businz.com}"
META_APP_ID="${META_APP_ID:-1713593973817679}"
PHASE1_COMMIT="${PHASE1_COMMIT:-a3794cc}"
ROLLBACK_COMMIT="${ROLLBACK_COMMIT:-643be4e}"

if [[ -w /root ]]; then
  REPORT_DIR="${REPORT_DIR:-/root/businzcalls-maintenance-reports}"
else
  REPORT_DIR="${REPORT_DIR:-/tmp/businzcalls-maintenance-reports}"
fi
mkdir -p "$REPORT_DIR"
chmod 700 "$REPORT_DIR" || true

DRY_RUN=false
AUTO_YES=false
REPORT_FILE=""

parse_common_flags() {
  for arg in "$@"; do
    case "$arg" in
      --dry-run) DRY_RUN=true ;;
      --yes) AUTO_YES=true ;;
    esac
  done
}

init_report() {
  local name="$1"
  local ts
  ts="$(date -u +%Y%m%d_%H%M%SZ)"
  REPORT_FILE="${REPORT_DIR}/${name}_${ts}.log"
  : > "$REPORT_FILE"
  chmod 600 "$REPORT_FILE"
  log_line "=== ${name} (UTC $(date -u +%FT%TZ)) dry_run=${DRY_RUN} ==="
}

log_line() {
  local msg="$1"
  printf '%s\n' "$msg"
  if [[ -n "$REPORT_FILE" ]]; then
    printf '%s\n' "$msg" >> "$REPORT_FILE"
  fi
}

pass() { log_line "[PASS] $1"; }
fail() { log_line "[FAIL] $1"; }
pend() { log_line "[PENDING] $1"; }
info() { log_line "[INFO] $1"; }

die() {
  fail "$1"
  exit 1
}

require_cmd() {
  local cmd="$1"
  command -v "$cmd" >/dev/null 2>&1 || die "Missing required command: $cmd"
}

require_app_dir() {
  [[ -d "$APP_DIR" ]] || die "Application directory not found: $APP_DIR"
  [[ -f "$APP_DIR/package.json" ]] || die "Not a Node app directory: $APP_DIR"
}

require_db_container() {
  docker ps --format '{{.Names}}' | grep -qx "$DB_CONTAINER" || die "Database container not running: $DB_CONTAINER"
}

# Parse `pm2 jlist` safely even when PM2 prints an out-of-date daemon
# warning banner before the JSON array.
pm2_is_online() {
  local app_name="$1"
  local raw
  raw="$(pm2 jlist 2>/dev/null || true)"
  PM2_RAW="$raw" PM2_TARGET="$app_name" node -e '
    const raw = process.env.PM2_RAW || "";
    const idx = raw.indexOf("[");
    if (idx === -1) process.exit(1);
    const list = JSON.parse(raw.slice(idx));
    const ok = list.some((p) => p.name === process.env.PM2_TARGET && p.pm2_env && p.pm2_env.status === "online");
    process.exit(ok ? 0 : 1);
  '
}

confirm_action() {
  local prompt="$1"
  if [[ "$DRY_RUN" == true ]]; then
    info "[dry-run] Skipping confirmation for: $prompt"
    return 0
  fi
  if [[ "$AUTO_YES" == true ]]; then
    return 0
  fi
  local ans=""
  read -rp "$prompt [yes/NO]: " ans
  [[ "$ans" == "yes" ]] || die "Aborted by user."
}

atomic_set_env_var() {
  local env_file="$1"
  local key="$2"
  local val="$3"
  ENV_FILE="$env_file" ENV_KEY="$key" ENV_VAL="$val" python3 - <<'PY'
import os, pathlib
target = pathlib.Path(os.environ['ENV_FILE'])
if not target.exists():
    raise SystemExit(f"Missing env file: {target}")
tmp = pathlib.Path(f"{target}.tmp.{os.getpid()}")
lines = [l for l in target.read_text().splitlines() if not l.startswith(f"{os.environ['ENV_KEY']}=")]
lines.append(f"{os.environ['ENV_KEY']}={os.environ['ENV_VAL']}")
tmp.write_text('\n'.join(lines) + '\n')
os.chmod(tmp, 0o600)
os.replace(tmp, target)
PY
}
