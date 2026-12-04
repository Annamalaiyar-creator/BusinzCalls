#!/usr/bin/env bash
set -euo pipefail

export TARGET_DB="${TARGET_DB:-businzcalls}"
export APP_ROLE="${APP_ROLE:-businzcalls_app}"
export MIGRATOR_ROLE="${MIGRATOR_ROLE:-businzcalls_migrator}"
export STORAGE_ROOT="${STORAGE_ROOT:-/var/lib/businzcalls-storage}"
export PM2_APP="${PM2_APP:-businzcalls-test}"
export DOMAIN="${DOMAIN:-calls.businz.com}"
export PG_HOST="${PG_HOST:-127.0.0.1}"
export PG_PORT="${PG_PORT:-5432}"
export BACKUP_ROOT="${BACKUP_ROOT:-/root/businzcalls-migration-backups}"
export DRY_RUN=false

for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=true ;;
  esac
done

log_info() { printf '[INFO] %s\n' "$1"; }
log_pass() { printf '[PASS] %s\n' "$1"; }
log_warn() { printf '[WARN] %s\n' "$1"; }
log_fail() { printf '[FAIL] %s\n' "$1" >&2; exit 1; }

confirm_production() {
  local prompt_msg="$1"
  if [[ "$DRY_RUN" == "true" ]]; then
    log_info "[DRY-RUN] Skipping confirmation: $prompt_msg"
    return 0
  fi
  printf '%s [type YES to proceed]: ' "$prompt_msg"
  local reply
  read -r reply
  if [[ "$reply" != "YES" ]]; then
    log_fail "Aborted by operator."
  fi
}

prompt_secret() {
  local var_name="$1"
  local label="$2"
  local val=""
  printf '%s: ' "$label" >&2
  read -rs val
  printf '\n' >&2
  if [[ -z "$val" ]]; then
    log_fail "Required secret '$label' cannot be empty."
  fi
  printf -v "$var_name" '%s' "$val"
}
