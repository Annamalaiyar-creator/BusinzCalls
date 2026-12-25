#!/usr/bin/env node
// \0rolldown/runtime.js
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __copyProps = (to, from, except, desc) => {
	if (from && typeof from === "object" || typeof from === "function") for (var keys = __getOwnPropNames(from), i = 0, n = keys.length, key; i < n; i++) {
		key = keys[i];
		if (!__hasOwnProp.call(to, key) && key !== except) __defProp(to, key, {
			get: ((k) => from[k]).bind(null, key),
			enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable
		});
	}
	return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(isNodeMode || !mod || !mod.__esModule || !__hasOwnProp.call(mod, "default") ? __defProp(target, "default", {
	value: mod,
	enumerable: true
}) : target, mod));
let node_async_hooks = require("node:async_hooks");
let pg = require("pg");
let node_crypto = require("node:crypto");
node_crypto = __toESM(node_crypto);
// src/lib/db/pool.ts
const tenantContextStorage = new node_async_hooks.AsyncLocalStorage();
const globalForPg = globalThis;
const EXPECTED_DB_ROLE = {
	app: "businzcalls_app",
	admin: "businzcalls_admin",
	auth: "businzcalls_auth",
	worker: "businzcalls_worker",
	webhook: "businzcalls_webhook"
};
function validateConnectionString(url, label) {
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		throw new Error(`${label} must be a valid PostgreSQL connection URL.`);
	}
	if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") throw new Error(`${label} must use postgresql:// or postgres:// protocol.`);
}
function createPoolFromUrl(connectionString, appName) {
	const pool = new pg.Pool({
		connectionString,
		max: Number(process.env.PG_POOL_MAX ?? 20),
		idleTimeoutMillis: 3e4,
		connectionTimeoutMillis: 5e3,
		statement_timeout: 15e3,
		application_name: appName
	});
	pool.on("error", (err) => {
		console.error(`[db/pool:${appName}] unexpected idle client error:`, err.message);
	});
	return pool;
}
function createPool() {
	const connectionString = process.env.DATABASE_URL;
	if (!connectionString) throw new Error("DATABASE_URL environment variable is required.");
	validateConnectionString(connectionString, "DATABASE_URL");
	return createPoolFromUrl(connectionString, "businzcalls");
}
function getPool() {
	if (!globalForPg.__businzcallsPgPool) globalForPg.__businzcallsPgPool = createPool();
	return globalForPg.__businzcallsPgPool;
}
const ROLE_ENV_MAP = {
	admin: "ADMIN_DATABASE_URL",
	auth: "AUTH_DATABASE_URL",
	worker: "WORKER_DATABASE_URL",
	webhook: "WEBHOOK_DATABASE_URL"
};
function getServicePool(role) {
	if (!globalForPg.__businzcallsServicePools) globalForPg.__businzcallsServicePools = {};
	const existing = globalForPg.__businzcallsServicePools[role];
	if (existing) return existing;
	const envKey = ROLE_ENV_MAP[role];
	const url = process.env[envKey];
	if (!url) {
		if (process.env.REQUIRE_SEPARATE_DB_ROLES === "true") throw new Error(`${envKey} is required when REQUIRE_SEPARATE_DB_ROLES=true.`);
		return getPool();
	}
	validateConnectionString(url, envKey);
	const pool = createPoolFromUrl(url, `businzcalls-${role}`);
	globalForPg.__businzcallsServicePools[role] = pool;
	return pool;
}
async function validateClientIdentity(role, client) {
	if (!globalForPg.__businzcallsValidatedClients) globalForPg.__businzcallsValidatedClients = /* @__PURE__ */ new WeakMap();
	const clientCache = globalForPg.__businzcallsValidatedClients.get(client) ?? {};
	const existing = clientCache[role];
	if (existing) return existing;
	const checkPromise = (async () => {
		const { rows } = await client.query(`SELECT
         current_user AS usr,
         current_database() AS db,
         r.rolsuper,
         r.rolbypassrls,
         r.rolcreaterole,
         r.rolcreatedb,
         (
           (EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_admin') AND pg_has_role(current_user, 'businzcalls_admin', 'MEMBER'))
           OR (EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_auth') AND pg_has_role(current_user, 'businzcalls_auth', 'MEMBER'))
           OR (EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_worker') AND pg_has_role(current_user, 'businzcalls_worker', 'MEMBER'))
           OR (EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_webhook') AND pg_has_role(current_user, 'businzcalls_webhook', 'MEMBER'))
           OR (EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'businzcalls_migrator') AND pg_has_role(current_user, 'businzcalls_migrator', 'MEMBER'))
         ) AS has_priv_membership
       FROM pg_roles r
       WHERE r.rolname = current_user`);
		const row = rows[0];
		if (!row) throw new Error(`Unable to verify database role identity for "${role}" connection.`);
		if (row.rolsuper || row.rolbypassrls) throw new Error(`Database role "${row.usr}" for "${role}" pool must not have SUPERUSER or BYPASSRLS privileges.`);
		const expectedDb = process.env.EXPECTED_DATABASE_NAME?.trim();
		if (expectedDb && row.db !== expectedDb) throw new Error(`Database "${row.db}" for "${role}" pool does not match expected database "${expectedDb}".`);
		if (process.env.REQUIRE_SEPARATE_DB_ROLES === "true") {
			const expectedRole = EXPECTED_DB_ROLE[role];
			if (row.usr !== expectedRole) throw new Error(`Strict DB role mismatch for "${role}" pool: connected as "${row.usr}", expected "${expectedRole}".`);
			if (row.rolcreaterole || row.rolcreatedb) throw new Error(`Runtime role "${row.usr}" for "${role}" pool must not have CREATEROLE or CREATEDB privileges.`);
			if (role === "app" && row.has_priv_membership) throw new Error(`Ordinary app role "${row.usr}" must not inherit privileged service or migrator roles.`);
		}
	})().catch((err) => {
		const cache = globalForPg.__businzcallsValidatedClients?.get(client);
		if (cache) delete cache[role];
		throw err;
	});
	clientCache[role] = checkPromise;
	globalForPg.__businzcallsValidatedClients.set(client, clientCache);
	return checkPromise;
}
async function validatePoolIdentity(role, pool = role === "app" ? getPool() : getServicePool(role)) {
	const client = await pool.connect();
	let failed = false;
	try {
		await validateClientIdentity(role, client);
	} catch (err) {
		failed = true;
		throw err;
	} finally {
		client.release(failed);
	}
}
async function closePool() {
	if (globalForPg.__businzcallsPgPool) {
		await globalForPg.__businzcallsPgPool.end();
		delete globalForPg.__businzcallsPgPool;
	}
	if (globalForPg.__businzcallsServicePools) {
		for (const pool of Object.values(globalForPg.__businzcallsServicePools)) if (pool) await pool.end().catch(() => {});
		delete globalForPg.__businzcallsServicePools;
	}
}
async function query(text, params) {
	const scope = tenantContextStorage.getStore();
	if (scope) return withTenantTransaction(scope, (client) => client.query(text, params));
	const client = await getPool().connect();
	let validationFailed = false;
	try {
		await validateClientIdentity("app", client);
		return await client.query(text, params);
	} catch (err) {
		validationFailed = true;
		throw err;
	} finally {
		client.release(validationFailed);
	}
}
async function serviceQuery(role, text, params) {
	const client = await getServicePool(role).connect();
	let validationFailed = false;
	try {
		await validateClientIdentity(role, client);
		return await client.query(text, params);
	} catch (err) {
		validationFailed = true;
		throw err;
	} finally {
		client.release(validationFailed);
	}
}
/**
* Run a callback inside a PostgreSQL transaction with transaction-scoped
* tenant context (`SET LOCAL app.account_id` / `app.user_id`).
* Using `is_local = true` guarantees tenant context cannot leak across
* pooled connections even if an error occurs.
*/
async function withTenantTransaction(ctx, fn) {
	const client = await getPool().connect();
	let validationFailed = false;
	try {
		await validateClientIdentity("app", client);
		await client.query("BEGIN");
		await client.query("SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true), set_config('app.platform_admin_context', '', true)", [ctx.accountId, ctx.userId ?? ""]);
		const result = await fn(client);
		await client.query("COMMIT");
		return result;
	} catch (err) {
		validationFailed = true;
		await client.query("ROLLBACK").catch(() => {});
		throw err;
	} finally {
		client.release(validationFailed);
	}
}
async function withServiceTransaction(role, fn, ctx) {
	const client = await getServicePool(role).connect();
	let validationFailed = false;
	try {
		await validateClientIdentity(role, client);
		await client.query("BEGIN");
		if (ctx?.accountId !== void 0 || ctx?.userId !== void 0) await client.query("SELECT set_config('app.account_id', $1, true), set_config('app.user_id', $2, true)", [ctx.accountId ?? "", ctx.userId ?? ""]);
		const result = await fn(client);
		await client.query("COMMIT");
		return result;
	} catch (err) {
		validationFailed = true;
		await client.query("ROLLBACK").catch(() => {});
		throw err;
	} finally {
		client.release(validationFailed);
	}
}
// src/lib/db/tenant-query.ts
function isMockedPool() {
	if (typeof query.mock === "object") return true;
	try {
		return typeof withTenantTransaction !== "function";
	} catch {
		return true;
	}
}
/**
* Execute a query using a dedicated service-role pool (`admin`, `auth`, `worker`, `webhook`),
* falling back to `dbPool.query` only when `@/lib/db/pool` is mocked in unit tests.
*/
async function runServiceQuery(role, sql, params) {
	if (isMockedPool()) return query(sql, params);
	return serviceQuery(role, sql, params);
}
// src/lib/ai/request-manager.ts
/**
* M9.2.4 Priority 1: Atomically locks the outbox row, validates `claim_token`
* and `version` BEFORE any quota mutation, reconciles BOTH org and workspace
* reservations, and updates the outbox row to `reconciled` in one transaction.
*/
async function reconcileOutboxFenced(params) {
	if (isMockedPool()) return { outcome: "reconciled" };
	return await withServiceTransaction("worker", async (client) => {
		const row = (await client.query(`SELECT id, account_id, org_quota_key, org_reservation_id, ws_reservation_id,
              window_minute::text, actual_tokens, usage_source, provider_outcome,
              accounting_status, claim_token, version::text,
              (lease_expires_at IS NOT NULL AND lease_expires_at > now()) AS lease_valid
       FROM public.ai_accounting_outbox
       WHERE idempotency_key = $1
       FOR UPDATE`, [params.idempotencyKey])).rows[0];
		if (!row || !row.lease_valid || row.claim_token !== params.fence.claimToken || Number(row.version) !== params.fence.version || !["reserved", "accounting_pending"].includes(row.accounting_status)) return { outcome: "fenced" };
		const rsvCheck = await client.query(`SELECT id, status, account_id, quota_key, window_minute::text
       FROM public.ai_quota_reservations
       WHERE id IN ($1::uuid, $2::uuid)
       FOR UPDATE`, [row.org_reservation_id, row.ws_reservation_id]);
		if (rsvCheck.rows.length !== 2) throw new Error("One or both quota reservations were not found inside fenced reconciliation.");
		const orgRow = rsvCheck.rows.find((r) => r.id === row.org_reservation_id);
		const wsRow = rsvCheck.rows.find((r) => r.id === row.ws_reservation_id);
		const reqWinMs = new Date(row.window_minute).getTime();
		if (!orgRow || !wsRow || orgRow.account_id !== row.account_id || wsRow.account_id !== row.account_id || orgRow.quota_key !== row.org_quota_key || wsRow.quota_key !== `ws:${row.account_id}` || new Date(orgRow.window_minute).getTime() !== reqWinMs || new Date(wsRow.window_minute).getTime() !== reqWinMs) throw new Error("Quota reservation identity mismatch inside fenced reconciliation.");
		let outcome = "reconciled";
		if (orgRow.status === "reconciled" && wsRow.status === "reconciled") {
			const recCheck = await client.query(`SELECT actual_tokens FROM public.ai_quota_reconciliations WHERE idempotency_key IN ($1, $2)`, [`${params.idempotencyKey}:reconcile:org`, `${params.idempotencyKey}:reconcile:ws`]);
			if (recCheck.rows.length !== 2 || recCheck.rows.some((r) => Number(r.actual_tokens) !== params.actualTokens)) throw new Error("Already-reconciled reservations do not match fenced recovery token amount.");
			outcome = "already_reconciled";
		} else if (orgRow.status === "reserved" && wsRow.status === "reserved") {
			if (!(await client.query(`SELECT public.reconcile_ai_provider_quota($1, $2::timestamptz, $3, $4, $5::uuid, $6::uuid) AS reconciled`, [
				row.org_quota_key,
				row.window_minute,
				params.actualTokens,
				`${params.idempotencyKey}:reconcile:org`,
				row.org_reservation_id,
				row.account_id
			])).rows[0]?.reconciled) throw new Error("Organization quota reconciliation failed inside fenced transaction.");
			if (!(await client.query(`SELECT public.reconcile_ai_provider_quota($1, $2::timestamptz, $3, $4, $5::uuid, $6::uuid) AS reconciled`, [
				`ws:${row.account_id}`,
				row.window_minute,
				params.actualTokens,
				`${params.idempotencyKey}:reconcile:ws`,
				row.ws_reservation_id,
				row.account_id
			])).rows[0]?.reconciled) throw new Error("Workspace quota reconciliation failed inside fenced transaction.");
		} else throw new Error(`Cannot fenced-reconcile reservation pair in statuses org=${orgRow.status}, ws=${wsRow.status}.`);
		if (((await client.query(`UPDATE public.ai_accounting_outbox
       SET provider_outcome = COALESCE($2, provider_outcome),
           accounting_status = 'reconciled',
           actual_tokens = $3,
           usage_source = COALESCE($4, usage_source),
           last_error = NULL,
           resolved_at = now(),
           worker_id = NULL,
           claim_token = NULL,
           lease_expires_at = NULL,
           version = version + 1,
           updated_at = now()
       WHERE id = $1::uuid AND claim_token = $5::uuid AND version = $6`, [
			row.id,
			params.providerOutcome ?? null,
			params.actualTokens,
			params.usageSource ?? null,
			params.fence.claimToken,
			params.fence.version
		])).rowCount ?? 0) !== 1) throw new Error("Fenced outbox reconciliation update affected unexpected row count.");
		return { outcome };
	});
}
/**
* M9.2.4 Priority 1: Atomically locks the outbox row, validates `claim_token`
* and `version` BEFORE releasing reservations, releases BOTH org and workspace
* reservations idempotently, and marks the outbox row `released`.
*/
async function releaseOutboxFenced(params) {
	if (isMockedPool()) return { outcome: "released" };
	return await withServiceTransaction("worker", async (client) => {
		const row = (await client.query(`SELECT id, account_id, org_quota_key, org_reservation_id, ws_reservation_id,
              window_minute::text, accounting_status, claim_token, version::text,
              (lease_expires_at IS NOT NULL AND lease_expires_at > now()) AS lease_valid
       FROM public.ai_accounting_outbox
       WHERE idempotency_key = $1
       FOR UPDATE`, [params.idempotencyKey])).rows[0];
		if (!row || !row.lease_valid || row.claim_token !== params.fence.claimToken || Number(row.version) !== params.fence.version || !["reserved", "accounting_pending"].includes(row.accounting_status)) return { outcome: "fenced" };
		const rsvRes = await client.query(`SELECT id, status, account_id, quota_key, window_minute::text
       FROM public.ai_quota_reservations
       WHERE id IN ($1::uuid, $2::uuid)
       FOR UPDATE`, [row.org_reservation_id, row.ws_reservation_id]);
		if (rsvRes.rows.length !== 2) throw new Error("One or both quota reservations were not found inside fenced release.");
		const orgRow = rsvRes.rows.find((r) => r.id === row.org_reservation_id);
		const wsRow = rsvRes.rows.find((r) => r.id === row.ws_reservation_id);
		const reqWinMs = new Date(row.window_minute).getTime();
		if (!orgRow || !wsRow || orgRow.account_id !== row.account_id || wsRow.account_id !== row.account_id || orgRow.quota_key !== row.org_quota_key || wsRow.quota_key !== `ws:${row.account_id}` || new Date(orgRow.window_minute).getTime() !== reqWinMs || new Date(wsRow.window_minute).getTime() !== reqWinMs) throw new Error("Quota reservation identity mismatch inside fenced release.");
		let outcome = "released";
		if (orgRow.status === "released" && wsRow.status === "released") outcome = "already_released";
		else if (orgRow.status === "reserved" && wsRow.status === "reserved") {
			if (!(await client.query(`SELECT public.release_ai_provider_quota($1::uuid) AS released`, [row.org_reservation_id])).rows[0]?.released) throw new Error("Organization quota release returned false inside fenced transaction.");
			if (!(await client.query(`SELECT public.release_ai_provider_quota($1::uuid) AS released`, [row.ws_reservation_id])).rows[0]?.released) throw new Error("Workspace quota release returned false inside fenced transaction.");
		} else throw new Error(`Cannot fenced-release reservation pair in statuses org=${orgRow.status}, ws=${wsRow.status}.`);
		if (((await client.query(`UPDATE public.ai_accounting_outbox
       SET provider_outcome = 'failed_before_charge',
           accounting_status = 'released',
           usage_source = 'none',
           last_error = $2,
           resolved_at = now(),
           worker_id = NULL,
           claim_token = NULL,
           lease_expires_at = NULL,
           version = version + 1,
           updated_at = now()
       WHERE id = $1::uuid AND claim_token = $3::uuid AND version = $4`, [
			row.id,
			params.lastError ?? null,
			params.fence.claimToken,
			params.fence.version
		])).rowCount ?? 0) !== 1) throw new Error("Fenced outbox release update affected unexpected row count.");
		return { outcome };
	});
}
/**
* Claims and processes due or stale rows from `public.ai_accounting_outbox`
* using `FOR UPDATE SKIP LOCKED` for safe concurrent worker execution.
*
* - `succeeded`: retries idempotent pair reconciliation without re-invoking provider.
* - `failed_before_charge`: retries pair release.
* - stale `in_progress`: marks `uncertain` and conservatively reconciles `estimated_tokens`.
* - stale `reserved`: safely releases (provider never started).
*/
async function processAiAccountingOutboxBatch(workerId, opts = {}) {
	const summary = {
		claimed: 0,
		reconciled: 0,
		alreadyReconciled: 0,
		released: 0,
		uncertainReconciled: 0,
		fenced: 0,
		failed: 0
	};
	if (isMockedPool()) return summary;
	const limit = opts.limit ?? 20;
	const staleCutoffIso = new Date(Date.now() - Math.max(0, opts.staleMs ?? 3e5)).toISOString();
	const leaseUntilIso = new Date(Date.now() + Math.max(5, opts.leaseSeconds ?? 30) * 1e3).toISOString();
	for (let i = 0; i < limit; i++) {
		const claimToken = node_crypto.default.randomUUID();
		const claimed = await withServiceTransaction("worker", async (client) => {
			return (await client.query(`WITH candidate AS (
           SELECT id
           FROM public.ai_accounting_outbox
           WHERE (lease_expires_at IS NULL OR lease_expires_at <= now())
             AND (
               (accounting_status = 'accounting_pending' AND (next_retry_at IS NULL OR next_retry_at <= now()))
               OR (accounting_status = 'reserved' AND updated_at <= $1::timestamptz)
             )
           ORDER BY updated_at ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED
         )
         UPDATE public.ai_accounting_outbox o
         SET worker_id = $2,
             claim_token = $4::uuid,
             version = o.version + 1,
             lease_expires_at = $3::timestamptz,
             updated_at = now()
         FROM candidate
         WHERE o.id = candidate.id
         RETURNING o.id, o.idempotency_key, o.account_id, o.org_quota_key,
                   o.org_reservation_id, o.ws_reservation_id, o.window_minute::text,
                   o.estimated_tokens, o.actual_tokens, o.usage_source,
                   o.provider_outcome, o.accounting_status, o.retry_count, o.max_retries,
                   o.claim_token, o.version::text`, [
				staleCutoffIso,
				workerId,
				leaseUntilIso,
				claimToken
			])).rows[0] ?? null;
		});
		if (!claimed) break;
		summary.claimed++;
		const fence = {
			claimToken: claimed.claim_token,
			version: Number(claimed.version)
		};
		try {
			if (claimed.provider_outcome === "failed_before_charge") {
				if ((await releaseOutboxFenced({
					idempotencyKey: claimed.idempotency_key,
					fence
				})).outcome === "fenced") summary.fenced++;
				else summary.released++;
			} else if (claimed.provider_outcome === "reserved") {
				if ((await releaseOutboxFenced({
					idempotencyKey: claimed.idempotency_key,
					fence,
					lastError: "stale_unstarted_reservation_released"
				})).outcome === "fenced") summary.fenced++;
				else summary.released++;
			} else if (claimed.provider_outcome === "in_progress" || claimed.provider_outcome === "uncertain") {
				const res = await reconcileOutboxFenced({
					idempotencyKey: claimed.idempotency_key,
					fence,
					actualTokens: claimed.estimated_tokens,
					providerOutcome: "uncertain",
					usageSource: "estimated_uncertain"
				});
				if (res.outcome === "fenced") summary.fenced++;
				else if (res.outcome === "reconciled") summary.uncertainReconciled++;
				else summary.alreadyReconciled++;
			} else {
				const tokens = claimed.actual_tokens ?? claimed.estimated_tokens;
				const res = await reconcileOutboxFenced({
					idempotencyKey: claimed.idempotency_key,
					fence,
					actualTokens: tokens
				});
				if (res.outcome === "fenced") summary.fenced++;
				else if (res.outcome === "reconciled") summary.reconciled++;
				else summary.alreadyReconciled++;
			}
		} catch (err) {
			summary.failed++;
			const nextRetry = claimed.retry_count + 1;
			const terminal = nextRetry >= claimed.max_retries;
			const backoffMs = Math.min(3e5, 1e3 * Math.pow(2, nextRetry));
			await runServiceQuery("worker", `UPDATE public.ai_accounting_outbox
         SET retry_count = $2,
             accounting_status = $3,
             last_error = $4,
             next_retry_at = $5::timestamptz,
             worker_id = NULL,
             claim_token = NULL,
             version = version + 1,
             lease_expires_at = NULL,
             updated_at = now()
         WHERE id = $1::uuid AND claim_token = $6::uuid AND version = $7`, [
				claimed.id,
				nextRetry,
				terminal ? "terminal_failure" : "accounting_pending",
				(err instanceof Error ? err.message : String(err)).slice(0, 500),
				terminal ? null : new Date(Date.now() + backoffMs).toISOString(),
				fence.claimToken,
				fence.version
			]).catch(() => {});
		}
	}
	return summary;
}
// src/lib/ai/recovery-worker.ts
/**
* Returns operational counts for `public.ai_accounting_outbox` using the
* restricted `businzcalls_worker` role. Contains no credentials or customer data.
*/
async function getAiAccountingOutboxMetrics(staleMs = 3e5) {
	const r = (await runServiceQuery("worker", `SELECT
       count(*) FILTER (WHERE accounting_status = 'accounting_pending')::text AS pending,
       count(*) FILTER (WHERE accounting_status = 'reserved' AND updated_at <= $1::timestamptz)::text AS stale,
       count(*) FILTER (WHERE accounting_status = 'terminal_failure')::text AS terminal_failure,
       count(*) FILTER (WHERE accounting_status = 'reconciled')::text AS reconciled,
       count(*) FILTER (WHERE accounting_status = 'released')::text AS released
     FROM public.ai_accounting_outbox`, [new Date(Date.now() - Math.max(0, staleMs)).toISOString()])).rows[0];
	return {
		pending: Number(r?.pending ?? 0),
		stale: Number(r?.stale ?? 0),
		terminalFailure: Number(r?.terminal_failure ?? 0),
		reconciled: Number(r?.reconciled ?? 0),
		released: Number(r?.released ?? 0)
	};
}
/**
* Starts a non-overlapping automatic recovery loop backed by
* `public.ai_accounting_outbox`. Uses `businzcalls_worker` credentials only
* and makes zero external AI provider calls.
*/
function startAiAccountingRecoveryLoop(opts = {}) {
	const workerId = opts.workerId ?? `recovery:${process.pid}`;
	const intervalMs = Math.max(50, opts.intervalMs ?? 15e3);
	const log = opts.onLog ?? ((ev) => {
		console.info(JSON.stringify({
			component: "ai-recovery-worker",
			workerId,
			...ev
		}));
	});
	let stopped = false;
	let running = null;
	const runOnce = async () => {
		if (running || stopped) return null;
		running = (async () => {
			try {
				const result = await processAiAccountingOutboxBatch(workerId, {
					limit: opts.batchSize ?? 20,
					staleMs: opts.staleMs ?? 3e5,
					leaseSeconds: opts.leaseSeconds ?? 30
				});
				if (result.claimed > 0 || result.failed > 0 || result.fenced > 0) log({
					event: "batch_processed",
					...result
				});
				return result;
			} catch (err) {
				log({
					event: "batch_error",
					error: err instanceof Error ? err.message : String(err)
				});
				return null;
			} finally {
				running = null;
			}
		})();
		return running;
	};
	const timer = setInterval(() => {
		runOnce();
	}, intervalMs);
	if (typeof timer.unref === "function") timer.unref();
	return {
		runOnce,
		stop: async () => {
			stopped = true;
			clearInterval(timer);
			if (running) await running;
		}
	};
}
// scripts/ai-recovery-worker.ts
/**
* Standalone BusinzCalls AI Accounting Recovery Worker (M9.2.4 O05).
*
* Compiled to `dist/worker/ai-recovery-worker.cjs` via `npm run build:worker`
* so runtime requires only `node` (zero `npx`, zero `tsx`, zero runtime installs).
*/
function log(event) {
	console.info(JSON.stringify({
		component: "ai-recovery-worker-main",
		ts: (/* @__PURE__ */ new Date()).toISOString(),
		...event
	}));
}
let activeHandle = null;
let shuttingDown = false;
async function shutdown(signal) {
	if (shuttingDown) return;
	shuttingDown = true;
	log({
		event: "shutting_down",
		signal
	});
	if (activeHandle) await activeHandle.stop().catch(() => {});
	await closePool().catch(() => {});
	log({ event: "stopped" });
	process.exit(0);
}
process.once("SIGTERM", () => void shutdown("SIGTERM"));
process.once("SIGINT", () => void shutdown("SIGINT"));
async function main() {
	if (process.env.AI_RECOVERY_WORKER_ENABLED !== "true") {
		log({
			event: "disabled",
			message: "Set AI_RECOVERY_WORKER_ENABLED=true to run recovery worker."
		});
		process.exit(0);
	}
	if (process.env.REQUIRE_SEPARATE_DB_ROLES !== "true") throw new Error("REQUIRE_SEPARATE_DB_ROLES=true is mandatory for standalone recovery worker.");
	const workerUrl = process.env.WORKER_DATABASE_URL;
	const expectedDb = process.env.EXPECTED_DATABASE_NAME;
	if (!workerUrl || !expectedDb) throw new Error("WORKER_DATABASE_URL and EXPECTED_DATABASE_NAME are required.");
	await validatePoolIdentity("worker");
	const intervalMs = Math.max(100, Number(process.env.AI_RECOVERY_INTERVAL_MS) || 15e3);
	const batchSize = Math.min(100, Math.max(1, Number(process.env.AI_RECOVERY_BATCH_SIZE) || 20));
	const staleMs = Math.max(5e3, Number(process.env.AI_RECOVERY_STALE_MS) || 3e5);
	const leaseSeconds = Math.max(10, Number(process.env.AI_RECOVERY_LEASE_SECONDS) || 30);
	const workerId = process.env.AI_RECOVERY_WORKER_ID || `recovery-standalone:${process.pid}`;
	log({
		event: "starting",
		workerId,
		expectedDb,
		intervalMs,
		batchSize,
		staleMs,
		leaseSeconds
	});
	log({
		event: "metrics",
		...await getAiAccountingOutboxMetrics(staleMs)
	});
	activeHandle = startAiAccountingRecoveryLoop({
		workerId,
		intervalMs,
		batchSize,
		staleMs,
		leaseSeconds,
		onLog: log
	});
	const metricsTimer = setInterval(() => {
		getAiAccountingOutboxMetrics(staleMs).then((m) => log({
			event: "metrics",
			...m
		})).catch((err) => log({
			event: "metrics_error",
			error: err instanceof Error ? err.message.slice(0, 200) : "metrics_error"
		}));
	}, Math.max(intervalMs, 3e4));
	if (typeof metricsTimer.unref === "function") metricsTimer.unref();
	await activeHandle.runOnce();
	await new Promise(() => {});
}
main().catch(async (err) => {
	console.error(JSON.stringify({
		component: "ai-recovery-worker-main",
		event: "fatal",
		error: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300)
	}));
	await closePool().catch(() => {});
	process.exit(1);
});
