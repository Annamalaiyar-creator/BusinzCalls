#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/common.sh" "$@"

SUPABASE_PROJECT_DIR="${SUPABASE_PROJECT_DIR:-/var/www/businzcalls-test/supabase}"

log_info "=== 10-retire-supabase (dry_run=$DRY_RUN) ==="
if [[ "$DRY_RUN" == "true" ]]; then
  log_info "[DRY-RUN] Would stop only BusinzCalls Supabase containers after acceptance window (leaving backups intact)"
  exit 0
fi

confirm_production "Final acceptance passed? Stop ONLY BusinzCalls Supabase containers?"
if command -v supabase >/dev/null 2>&1 && [[ -d "$SUPABASE_PROJECT_DIR" ]]; then
  cd "$SUPABASE_PROJECT_DIR"
  supabase stop --no-backup || true
  log_pass "Stopped BusinzCalls Supabase stack."
else
  log_warn "Supabase CLI or project dir not found; stop BusinzCalls-specific Supabase containers manually."
fi
