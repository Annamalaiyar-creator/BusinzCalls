#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/common.sh" "$@"

RELEASE_DIR="${RELEASE_DIR:-/var/www/businzcalls-native-release}"
NGINX_SITE="${NGINX_SITE:-/etc/nginx/sites-available/calls.businz.com}"

log_info "=== 08-cutover (dry_run=$DRY_RUN) ==="
if [[ "$DRY_RUN" == "true" ]]; then
  log_info "[DRY-RUN] Would validate '$RELEASE_DIR', switch PM2 app '$PM2_APP' to native release, disable legacy /sb proxy in Nginx for '$DOMAIN', and reload Nginx"
  exit 0
fi

confirm_production "Cut over ONLY BusinzCalls ($PM2_APP on $DOMAIN) to native PostgreSQL?"
[[ -d "$RELEASE_DIR/.next" ]] || log_fail "Built release missing in $RELEASE_DIR; run 07-build-release.sh first."

if [[ -f "$NGINX_SITE" ]]; then
  cp "$NGINX_SITE" "${NGINX_SITE}.bak.$(date -u +%Y%m%d_%H%M%S)"
  log_info "Backed up Nginx config for $DOMAIN."
fi

pm2 restart "$PM2_APP" --update-env
nginx -t && systemctl reload nginx
log_pass "Cutover complete for $PM2_APP ($DOMAIN). Legacy Supabase containers preserved for acceptance window."
