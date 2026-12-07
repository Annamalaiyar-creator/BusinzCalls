#!/usr/bin/env node
/**
 * Secure CLI provisioning script for the initial Platform Super Admin.
 * No hardcoded passwords; reads from env vars or interactive stdin.
 *
 * Usage:
 *   SUPER_ADMIN_EMAIL="admin@businz.com" \
 *   SUPER_ADMIN_NAME="Platform Owner" \
 *   SUPER_ADMIN_PASSWORD="..." \
 *   node scripts/provision-super-admin.mjs
 */

import crypto from 'node:crypto';
import readline from 'node:readline';
import { promisify } from 'node:util';
import { Pool } from 'pg';

const scryptAsync = promisify(crypto.scrypt);

async function hashPassword(password) {
  if (typeof password !== 'string' || password.length < 12) {
    throw new Error('Super Admin password must be at least 12 characters long.');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scryptAsync(password, salt, 64);
  return `scrypt$${salt}$${Buffer.from(derived).toString('hex')}`;
}

function prompt(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) =>
    rl.question(question, (ans) => {
      rl.close();
      resolve(ans.trim());
    })
  );
}

async function main() {
  const connectionString = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL or MIGRATION_DATABASE_URL is required.');
  }

  const email = (process.env.SUPER_ADMIN_EMAIL || (await prompt('Super Admin Email: '))).toLowerCase();
  const fullName = process.env.SUPER_ADMIN_NAME || (await prompt('Full Name: ')) || 'Super Admin';
  const password = process.env.SUPER_ADMIN_PASSWORD || (await prompt('Password (min 12 chars): '));

  if (!email || !email.includes('@')) {
    throw new Error('Valid email is required.');
  }

  const passwordHash = await hashPassword(password);
  const pool = new Pool({ connectionString, max: 1 });
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.platform_admin_context', '1', true)`);

    const res = await client.query(
      `INSERT INTO public.platform_admins (email, full_name, password_hash, role, is_active)
       VALUES ($1, $2, $3, 'super_admin', true)
       ON CONFLICT (email) DO NOTHING
       RETURNING id, email, role`,
      [email, fullName, passwordHash]
    );

    if (res.rows.length === 0) {
      console.log(`Super Admin already exists for ${email}; no changes made.`);
    } else {
      const admin = res.rows[0];
      await client.query(
        `INSERT INTO public.platform_audit_logs (admin_id, admin_email, action, target_type, target_id, details)
         VALUES ($1, $2, 'admin.provisioned_cli', 'platform_admin', $3, '{"source":"cli"}'::jsonb)`,
        [admin.id, admin.email, String(admin.id)]
      );
      console.log(`Provisioned Super Admin: ${admin.email} (${admin.id})`);
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error('[provision-super-admin] failed:', err.message);
  process.exit(1);
});
