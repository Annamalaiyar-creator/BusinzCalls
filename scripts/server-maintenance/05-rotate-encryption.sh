#!/usr/bin/env bash
# 05-rotate-encryption.sh — Transactional ENCRYPTION_KEY rotation reusing src/lib/whatsapp/encryption.ts.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=_lib.sh
source "${SCRIPT_DIR}/_lib.sh"

parse_common_flags "$@"
init_report "05-rotate-encryption"

for cmd in docker node python3 pm2; do
  require_cmd "$cmd"
done
require_app_dir
require_db_container

ENV_FILE="${APP_DIR}/.env.local"
[[ -f "$ENV_FILE" ]] || die "Missing ${ENV_FILE}"

KEY_DIR="/root/businzcalls-key-staging"
if [[ ! -w /root ]]; then
  KEY_DIR="/tmp/businzcalls-key-staging"
fi
mkdir -p "$KEY_DIR"
chmod 700 "$KEY_DIR"

OLD_KEY_FILE="${KEY_DIR}/old_encryption_key.env"
NEW_KEY_FILE="${KEY_DIR}/new_encryption_key.env"
CIPHER_BAK="${KEY_DIR}/cipher_backup_$(date -u +%Y%m%d_%H%M%S).json"

grep -E '^ENCRYPTION_KEY=[0-9a-fA-F]{64}$' "$ENV_FILE" > "$OLD_KEY_FILE" || die "Valid 64-char hex ENCRYPTION_KEY not found in ${ENV_FILE}"
chmod 600 "$OLD_KEY_FILE"
node -e "const c=require('crypto'); console.log('ENCRYPTION_KEY='+c.randomBytes(32).toString('hex'))" > "$NEW_KEY_FILE"
chmod 600 "$NEW_KEY_FILE"
pass "Staged OLD and NEW encryption keys in ${KEY_DIR} (mode 600)"

run_reencrypt() {
  local target_container="$1"
  local apply_changes="$2"
  cd "$APP_DIR"
  TARGET_CONTAINER="$target_container" APPLY_CHANGES="$apply_changes" OLD_KEY_FILE="$OLD_KEY_FILE" NEW_KEY_FILE="$NEW_KEY_FILE" CIPHER_BAK="$CIPHER_BAK" \
  node --experimental-strip-types - <<'EOF'
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const container = process.env.TARGET_CONTAINER;
const applyChanges = process.env.APPLY_CHANGES === 'true';
const oldKey = fs.readFileSync(process.env.OLD_KEY_FILE, 'utf8').trim().split('=')[1];
const newKey = fs.readFileSync(process.env.NEW_KEY_FILE, 'utf8').trim().split('=')[1];

function appCrypto(mode, key, text) {
  return execFileSync(
    'node',
    ['--experimental-strip-types', '--input-type=module', '-e',
     `import fs from 'node:fs';
      import { encrypt, decrypt } from './src/lib/whatsapp/encryption.ts';
      const input = fs.readFileSync(0, 'utf8');
      process.stdout.write(process.argv[1] === 'dec' ? decrypt(input) : encrypt(input));`,
     mode],
    { env: { ...process.env, ENCRYPTION_KEY: key }, input: text, encoding: 'utf8' }
  );
}

const targets = [
  ['whatsapp_config', 'id', 'access_token'],
  ['whatsapp_config', 'id', 'verify_token'],
  ['ai_config', 'id', 'api_key'],
  ['ai_config', 'id', 'embeddings_api_key'],
  ['webhook_endpoints', 'id', 'secret'],
  ['integrations', 'id', 'credentials'],
];

const backupRows = [];
const sql = [];

for (const [table, pk, col] of targets) {
  const raw = execFileSync(
    'docker',
    ['exec', '-i', container, 'psql', '-U', 'postgres', '-d', 'postgres', '-At', '-F', '\t', '-c',
     `SELECT ${pk}, ${col} FROM public.${table} WHERE ${col} IS NOT NULL;`],
    { encoding: 'utf8' }
  ).trim();
  if (!raw) {
    console.log(`[PASS] ${table}.${col}: 0 rows`);
    continue;
  }
  const lines = raw.split('\n');
  for (const line of lines) {
    const idx = line.indexOf('\t');
    const id = line.slice(0, idx);
    const val = line.slice(idx + 1);
    const parts = val.split(':');
    if (parts.length !== 2 && parts.length !== 3) {
      throw new Error(`Unexpected non-encrypted format in ${table}.${col} (id=${id})`);
    }
    const plain = appCrypto('dec', oldKey, val);
    const reEnc = appCrypto('enc', newKey, plain);
    if (appCrypto('dec', newKey, reEnc) !== plain) {
      throw new Error(`Round-trip verification failed for ${table}.${col} (id=${id})`);
    }
    backupRows.push({ table, pk, id, col, ciphertext: val });
    sql.push(`UPDATE public.${table} SET ${col} = '${reEnc.replace(/'/g, "''")}' WHERE ${pk} = '${id.replace(/'/g, "''")}';`);
  }
  console.log(`[PASS] ${table}.${col}: ${lines.length} row(s) verified`);
}

if (applyChanges) {
  fs.writeFileSync(process.env.CIPHER_BAK, JSON.stringify(backupRows, null, 2), { mode: 0o600 });
  if (sql.length > 0) {
    execFileSync(
      'docker',
      ['exec', '-i', container, 'psql', '-U', 'postgres', '-d', 'postgres', '--single-transaction', '-v', 'ON_ERROR_STOP=1'],
      { input: sql.join('\n') + '\n', encoding: 'utf8' }
    );
  }
  console.log(`[PASS] Committed ${sql.length} re-encrypted field(s) in ${container}`);
}
EOF
}

# Dry-run verification on production DB (read-only) first
run_reencrypt "$DB_CONTAINER" "false"
pass "Dry-run decryption and re-encryption verification succeeded"

if [[ "$DRY_RUN" == true ]]; then
  info "[dry-run] Stopping before modifying ${DB_CONTAINER} or ${ENV_FILE}"
  pass "Dry-run completed"
  exit 0
fi

confirm_action "Stop PM2 '${PM2_APP}', re-encrypt all 6 credential columns in '${DB_CONTAINER}', and update '${ENV_FILE}'?"
on_rot_err() {
  fail "Rotation aborted; '${PM2_APP}' may be stopped. Inspect ${REPORT_FILE} and ${KEY_DIR} before restarting."
}
trap on_rot_err ERR

pm2 stop "$PM2_APP"
pass "Stopped PM2 '${PM2_APP}' to prevent concurrent credential writes"

run_reencrypt "$DB_CONTAINER" "true"
pass "Saved targeted ciphertext backup to ${CIPHER_BAK}"

NEW_KEY_VAL="$(cut -d= -f2- "$NEW_KEY_FILE")"
atomic_set_env_var "$ENV_FILE" "ENCRYPTION_KEY" "$NEW_KEY_VAL"
unset NEW_KEY_VAL
pass "Atomically updated ENCRYPTION_KEY in ${ENV_FILE}"

# Verify all DB rows decrypt cleanly with the NEW key now in .env.local
OLD_KEY_FILE="$NEW_KEY_FILE" run_reencrypt "$DB_CONTAINER" "false"
pass "Verified all re-encrypted credentials decrypt cleanly with the new ENCRYPTION_KEY"

pm2 restart "$PM2_APP" --update-env
pass "Restarted PM2 '${PM2_APP}' with new ENCRYPTION_KEY"
info "Sanitized report written to: ${REPORT_FILE}"
