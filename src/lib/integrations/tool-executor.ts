import { withTenantTransaction } from '@/lib/db/pool';
import { decrypt } from '@/lib/whatsapp/encryption';
import {
  buildAuthHeaders,
  sanitizeCustomHeaders,
} from '@/lib/integrations/auth-headers';
import {
  redactHeaders,
  safeIntegrationFetch,
  validateIntegrationTargetUrl,
} from '@/lib/integrations/ssrf-fetch';
import {
  callRemoteMcpTool,
  sanitizeExternalText,
} from '@/lib/integrations/mcp-client';
import { checkRateLimit } from '@/lib/rate-limit';

export type ToolRiskLevel =
  | 'read_only'
  | 'low_risk_write'
  | 'approval_required'
  | 'prohibited';

export interface IntegrationToolRow {
  id: string;
  account_id: string;
  integration_id: string;
  name: string;
  description: string;
  source_type: 'rest_api' | 'mcp';
  http_method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  endpoint_path: string;
  input_schema: Record<string, unknown>;
  required_fields: string[];
  response_mapping: Record<string, string>;
  risk_level: ToolRiskLevel;
  requires_approval: boolean;
  is_approved: boolean;
  is_enabled: boolean;
  timeout_ms: number;
  rate_limit_per_min: number;
}

export interface ExecuteToolParams {
  accountId: string;
  integrationId: string;
  toolId: string;
  input: Record<string, unknown>;
  agentId?: string | null;
  conversationId?: string | null;
  userId?: string | null;
  idempotencyKey?: string | null;
  dryRun?: boolean;
  approvedRequestId?: string | null;
}

export interface ExecuteToolResult {
  ok: boolean;
  status:
    | 'success'
    | 'failed'
    | 'blocked'
    | 'pending_approval'
    | 'timeout'
    | 'dry_run';
  data?: unknown;
  mappedFields?: Record<string, unknown>;
  approvalId?: string;
  sanitizedRequest?: {
    method: string;
    url: string;
    headers: Record<string, string>;
    body?: unknown;
  };
  error?: string;
  durationMs: number;
}

function getByPath(obj: unknown, path: string): unknown {
  if (!obj || typeof obj !== 'object' || !path) return undefined;
  const parts = path.split('.').filter(Boolean);
  let cur: unknown = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== 'object') {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

export function applyResponseMapping(
  raw: unknown,
  mapping: Record<string, string> | null | undefined
): Record<string, unknown> {
  if (!mapping || typeof mapping !== 'object') return {};
  const mapped: Record<string, unknown> = {};
  for (const [targetField, sourcePath] of Object.entries(mapping)) {
    if (typeof sourcePath !== 'string' || !sourcePath.trim()) continue;
    const val = getByPath(raw, sourcePath.trim());
    if (val !== undefined) {
      mapped[targetField] =
        typeof val === 'string' ? sanitizeExternalText(val, 1000) : val;
    }
  }
  return mapped;
}

export function sanitizeValue(val: unknown, depth = 0): unknown {
  if (depth > 5) return '[truncated]';
  if (typeof val === 'string') return sanitizeExternalText(val, 2000);
  if (Array.isArray(val)) {
    return val.slice(0, 50).map((v) => sanitizeValue(v, depth + 1));
  }
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      const lower = k.toLowerCase();
      if (
        lower.includes('password') ||
        lower.includes('secret') ||
        lower.includes('api_key') ||
        lower.includes('access_token')
      ) {
        out[k] = '***';
      } else {
        out[k] = sanitizeValue(v, depth + 1);
      }
    }
    return out;
  }
  return val;
}

function interpolatePath(
  templatePath: string,
  input: Record<string, unknown>
): string {
  return templatePath.replace(/\{([a-zA-Z0-9_]+)\}/g, (_m, key) => {
    const v = input[key];
    return v !== undefined && v !== null ? encodeURIComponent(String(v)) : '';
  });
}

/**
 * Server-enforced Universal Integration Tool Executor.
 * Enforces tenant isolation, agent permissions, approval gates, idempotency,
 * SSRF protection, response mapping, and audit logging.
 */
export async function executeIntegrationTool(
  params: ExecuteToolParams
): Promise<ExecuteToolResult> {
  const start = Date.now();
  const sanitizedInput = sanitizeValue(params.input) as Record<string, unknown>;

  const recordAudit = async (
    status: ExecuteToolResult['status'],
    output: unknown,
    errorMessage: string | null,
    durationMs: number
  ) => {
    await withTenantTransaction(
      { accountId: params.accountId, userId: params.userId ?? undefined },
      async (client) => {
        await client.query(
          `INSERT INTO public.integration_tool_executions (
             account_id, integration_id, tool_id, agent_id, conversation_id,
             idempotency_key, status, sanitized_input, sanitized_output,
             error_message, duration_ms, executed_by
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10, $11, $12)`,
          [
            params.accountId,
            params.integrationId,
            params.toolId,
            params.agentId ?? null,
            params.conversationId ?? null,
            params.idempotencyKey ?? null,
            status,
            JSON.stringify(sanitizedInput),
            output !== undefined ? JSON.stringify(sanitizeValue(output)) : null,
            errorMessage,
            durationMs,
            params.userId ?? null,
          ]
        );
      }
    ).catch(() => {});
  };

  try {
    const context = await withTenantTransaction(
      { accountId: params.accountId, userId: params.userId ?? undefined },
      async (client) => {
        const { rows: intRows } = await client.query<{
          id: string;
          base_url: string | null;
          auth_type: string;
          credentials: string | null;
          encrypted_credentials: string | null;
          custom_headers: Record<string, unknown> | null;
          connection_method: string;
          is_enabled: boolean;
          revoked_at: string | null;
          timeout_ms: number;
        }>(
          `SELECT id, base_url, auth_type, credentials, encrypted_credentials,
                  custom_headers, connection_method, is_enabled, revoked_at, timeout_ms
           FROM public.integrations
           WHERE id = $1 AND account_id = $2
           LIMIT 1`,
          [params.integrationId, params.accountId]
        );
        const integration = intRows[0];
        if (!integration) {
          return { error: 'Integration not found' as const };
        }
        if (!integration.is_enabled || integration.revoked_at) {
          return { error: 'Integration is disabled or revoked' as const };
        }

        const { rows: toolRows } = await client.query<IntegrationToolRow>(
          `SELECT * FROM public.integration_tools
           WHERE id = $1 AND integration_id = $2 AND account_id = $3
           LIMIT 1`,
          [params.toolId, params.integrationId, params.accountId]
        );
        const tool = toolRows[0];
        if (!tool) {
          return { error: 'Integration tool not found' as const };
        }
        if (tool.risk_level === 'prohibited') {
          return { error: 'Tool is classified as prohibited' as const };
        }
        if (!tool.is_approved || !tool.is_enabled) {
          return {
            error: 'Tool is disabled or awaiting workspace owner approval' as const,
          };
        }

        // Agent-specific server-side permission check
        if (params.agentId) {
          const { rows: permRows } = await client.query<{
            is_enabled: boolean;
            allow_write: boolean;
          }>(
            `SELECT is_enabled, allow_write
             FROM public.ai_agent_integration_tools
             WHERE account_id = $1 AND agent_id = $2 AND tool_id = $3
             LIMIT 1`,
            [params.accountId, params.agentId, params.toolId]
          );
          const perm = permRows[0];
          if (!perm || !perm.is_enabled) {
            return { error: 'AI agent is not authorized to use this tool' as const };
          }
          if (tool.risk_level !== 'read_only' && !perm.allow_write) {
            return {
              error: 'AI agent does not have write permission for this tool' as const,
            };
          }
        }

        // Idempotency check for write operations
        if (params.idempotencyKey && tool.risk_level !== 'read_only') {
          const { rows: dupRows } = await client.query<{ id: string }>(
            `SELECT id FROM public.integration_tool_executions
             WHERE account_id = $1 AND idempotency_key = $2
             LIMIT 1`,
            [params.accountId, params.idempotencyKey]
          );
          if (dupRows[0]) {
            return {
              error: 'Duplicate write operation blocked by idempotency guard' as const,
            };
          }
        }

        return { integration, tool };
      }
    );

    if ('error' in context && context.error) {
      const durationMs = Date.now() - start;
      await recordAudit('blocked', null, context.error, durationMs);
      return {
        ok: false,
        status: 'blocked',
        error: context.error,
        durationMs,
      };
    }

    const { integration, tool } = context;

    // Rate limit per integration & per agent
    const intLimit = checkRateLimit(`int-exec:${integration.id}`, {
      limit: tool.rate_limit_per_min ?? 30,
      windowMs: 60_000,
    });
    if (!intLimit.success) {
      const durationMs = Date.now() - start;
      await recordAudit('blocked', null, 'Integration tool rate limit exceeded', durationMs);
      return {
        ok: false,
        status: 'blocked',
        error: 'Integration tool rate limit exceeded',
        durationMs,
      };
    }
    if (params.agentId) {
      const agentLimit = checkRateLimit(`agent-exec:${params.agentId}`, {
        limit: 30,
        windowMs: 60_000,
      });
      if (!agentLimit.success) {
        const durationMs = Date.now() - start;
        await recordAudit('blocked', null, 'Agent tool rate limit exceeded', durationMs);
        return {
          ok: false,
          status: 'blocked',
          error: 'Agent tool rate limit exceeded',
          durationMs,
        };
      }
    }

    // Validate required fields
    for (const reqField of tool.required_fields ?? []) {
      const v = params.input[reqField];
      if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) {
        const durationMs = Date.now() - start;
        const msg = `Missing required field: ${reqField}`;
        await recordAudit('failed', null, msg, durationMs);
        return { ok: false, status: 'failed', error: msg, durationMs };
      }
    }

    // Build headers & SSRF-safe URL
    if (!integration.base_url) {
      throw new Error('Integration base_url is not configured');
    }
    let creds: Record<string, unknown> = {};
    const enc =
      integration.credentials || integration.encrypted_credentials || '';
    if (enc) {
      creds = JSON.parse(decrypt(enc));
    }
    const authHeaders = buildAuthHeaders(integration.auth_type, creds);
    const customHeaders = sanitizeCustomHeaders(integration.custom_headers);
    const mergedHeaders = { ...customHeaders, ...authHeaders };

    const resolvedPath =
      tool.source_type === 'mcp'
        ? ''
        : interpolatePath(tool.endpoint_path || '/', params.input);
    const targetUrl = await validateIntegrationTargetUrl(
      integration.base_url,
      resolvedPath
    );

    const sanitizedRequest = {
      method: tool.source_type === 'mcp' ? 'POST (MCP tools/call)' : tool.http_method,
      url: targetUrl,
      headers: redactHeaders(mergedHeaders),
      body: sanitizedInput,
    };

    // Dry-run mode for write tools in Playground
    if (params.dryRun && tool.risk_level !== 'read_only') {
      const durationMs = Date.now() - start;
      await recordAudit('dry_run', { dryRun: true, sanitizedRequest }, null, durationMs);
      return {
        ok: true,
        status: 'dry_run',
        data: { simulated: true, message: 'Dry run completed — external write was not sent.' },
        sanitizedRequest,
        durationMs,
      };
    }

    // Human approval gate
    const needsApproval =
      tool.risk_level === 'approval_required' || tool.requires_approval;
    if (needsApproval && !params.approvedRequestId) {
      const approvalId = await withTenantTransaction(
        { accountId: params.accountId, userId: params.userId ?? undefined },
        async (client) => {
          const { rows } = await client.query<{ id: string }>(
            `INSERT INTO public.integration_tool_approvals (
               account_id, integration_id, tool_id, agent_id, conversation_id,
               requested_by, status, sanitized_input
             ) VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7::jsonb)
             RETURNING id`,
            [
              params.accountId,
              params.integrationId,
              params.toolId,
              params.agentId ?? null,
              params.conversationId ?? null,
              params.userId ?? null,
              JSON.stringify(sanitizedInput),
            ]
          );
          return rows[0].id;
        }
      );
      const durationMs = Date.now() - start;
      await recordAudit('pending_approval', { approvalId }, null, durationMs);
      return {
        ok: false,
        status: 'pending_approval',
        approvalId,
        sanitizedRequest,
        durationMs,
      };
    }

    // Execute external call
    const timeoutMs = tool.timeout_ms || integration.timeout_ms || 10_000;
    let rawOutput: unknown;

    if (tool.source_type === 'mcp') {
      rawOutput = await callRemoteMcpTool({
        serverUrl: integration.base_url,
        headers: mergedHeaders,
        toolName: tool.name,
        args: params.input,
        timeoutMs,
      });
    } else {
      let urlToCall = targetUrl;
      let bodyStr: string | undefined;
      if (tool.http_method === 'GET') {
        const u = new URL(targetUrl);
        for (const [k, v] of Object.entries(params.input)) {
          if (!tool.endpoint_path.includes(`{${k}}`) && v !== undefined && v !== null) {
            u.searchParams.set(k, String(v));
          }
        }
        urlToCall = u.toString();
      } else {
        bodyStr = JSON.stringify(params.input);
      }

      const res = await safeIntegrationFetch(urlToCall, {
        method: tool.http_method,
        headers: {
          'Content-Type': 'application/json',
          ...mergedHeaders,
        },
        body: bodyStr,
        timeoutMs,
      });
      if (!res.ok) {
        const durationMs = Date.now() - start;
        const msg = `External integration returned HTTP ${res.status}`;
        await recordAudit('failed', res.json ?? res.text, msg, durationMs);
        return {
          ok: false,
          status: 'failed',
          error: msg,
          sanitizedRequest,
          data: sanitizeValue(res.json ?? res.text),
          durationMs,
        };
      }
      rawOutput = res.json ?? res.text;
    }

    const sanitizedOutput = sanitizeValue(rawOutput);
    const mappedFields = applyResponseMapping(rawOutput, tool.response_mapping);
    const durationMs = Date.now() - start;

    await recordAudit('success', sanitizedOutput, null, durationMs);
    return {
      ok: true,
      status: 'success',
      data: sanitizedOutput,
      mappedFields,
      sanitizedRequest,
      durationMs,
    };
  } catch (err) {
    const durationMs = Date.now() - start;
    const isTimeout =
      err instanceof Error &&
      (err.name === 'TimeoutError' || err.message.toLowerCase().includes('timeout'));
    const status = isTimeout ? 'timeout' : 'failed';
    const msg = err instanceof Error ? err.message : 'Tool execution failed';
    await recordAudit(status, null, msg, durationMs);
    return {
      ok: false,
      status,
      error: msg,
      durationMs,
    };
  }
}
