#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/common.sh" "$@"

RELEASE_DIR="${RELEASE_DIR:-/var/www/businzcalls-native-release}"
NGINX_SITE="${NGINX_SITE:-/etc/nginx/sites-available/calls.businz.com}"
APP_PORT="${APP_PORT:-3000}"

log_info "=== 08-cutover (dry_run=$DRY_RUN) ==="
if [[ "$DRY_RUN" == "true" ]]; then
  log_info "[DRY-RUN] Would validate '$RELEASE_DIR', switch PM2 app '$PM2_APP' to standalone native release, disable /sb/ and add 16k/SSE buffers in Nginx for '$DOMAIN', and reload Nginx"
  exit 0
fi

confirm_production "Cut over ONLY BusinzCalls ($PM2_APP on $DOMAIN) to native PostgreSQL?"
[[ -f "$RELEASE_DIR/.next/standalone/server.js" ]] || log_fail "Built standalone release missing in $RELEASE_DIR/.next/standalone/server.js"
[[ -f "$RELEASE_DIR/.env.local" ]] || log_fail "Missing $RELEASE_DIR/.env.local"

if [[ -f "$NGINX_SITE" ]]; then
  NGINX_BAK="${NGINX_SITE}.bak.$(date -u +%Y%m%d_%H%M%S)"
  cp "$NGINX_SITE" "$NGINX_BAK"
  log_info "Backed up Nginx config to $NGINX_BAK."

  cat > "$NGINX_SITE" <<EOF
server {
    server_name $DOMAIN;

    proxy_buffer_size 16k;
    proxy_buffers 4 16k;
    proxy_busy_buffers_size 32k;

    location /sb/ {
        return 410;
    }

    location /api/realtime/events {
        proxy_pass http://127.0.0.1:${APP_PORT};
        proxy_http_version 1.1;
        proxy_set_header Connection '';
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 86400s;
    }

    location / {
        proxy_pass http://127.0.0.1:${APP_PORT};
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_cache_bypass \$http_upgrade;
    }

    listen 443 ssl; # managed by Certbot
    ssl_certificate /etc/letsencrypt/live/${DOMAIN}/fullchain.pem; # managed by Certbot
    ssl_certificate_key /etc/letsencrypt/live/${DOMAIN}/privkey.pem; # managed by Certbot
    include /etc/letsencrypt/options-ssl-nginx.conf; # managed by Certbot
    ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem; # managed by Certbot
}

server {
    if (\$host = $DOMAIN) {
        return 301 https://\$host\$request_uri;
    } # managed by Certbot

    listen 80;
    server_name $DOMAIN;
    return 404; # managed by Certbot
}
EOF

  if ! nginx -t; then
    cp "$NGINX_BAK" "$NGINX_SITE"
    log_fail "nginx -t failed; restored backup $NGINX_BAK."
  fi
fi

cd "$RELEASE_DIR"
npm prune --omit=dev

set -a
# shellcheck disable=SC1091
source "$RELEASE_DIR/.env.local"
set +a

pm2 delete "$PM2_APP" >/dev/null 2>&1 || true
PORT="$APP_PORT" HOSTNAME=127.0.0.1 pm2 start "$RELEASE_DIR/.next/standalone/server.js" --name "$PM2_APP" --cwd "$RELEASE_DIR"
pm2 save

if command -v nginx >/dev/null 2>&1; then
  systemctl reload nginx
fi

log_pass "Cutover complete for $PM2_APP ($DOMAIN). Legacy Supabase containers preserved for acceptance window."
