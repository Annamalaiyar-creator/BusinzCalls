#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/common.sh" "$@"

APP_DIR="${APP_DIR:-/var/www/businzcalls-test}"
RELEASE_DIR="${RELEASE_DIR:-/var/www/businzcalls-native-release}"

log_info "=== 07-build-release (dry_run=$DRY_RUN) ==="
if [[ "$DRY_RUN" == "true" ]]; then
  log_info "[DRY-RUN] Would sync clean release to '$RELEASE_DIR', install deps, and build Next.js with webpack without Supabase env vars"
  exit 0
fi

confirm_production "Build native release in $RELEASE_DIR?"
mkdir -p "$RELEASE_DIR"
rsync -a --delete --exclude='.git' --exclude='node_modules' --exclude='.next' "$APP_DIR/" "$RELEASE_DIR/"
cd "$RELEASE_DIR"
npm ci
NEXT_PUBLIC_SUPABASE_URL="" NEXT_PUBLIC_SUPABASE_ANON_KEY="" npx next build --webpack
npm prune --omit=dev
log_pass "Isolated release built successfully in $RELEASE_DIR."
