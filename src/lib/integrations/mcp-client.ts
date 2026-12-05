import {
  safeIntegrationFetch,
  validateIntegrationTargetUrl,
} from '@/lib/integrations/ssrf-fetch';

export interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpInitializeResult {
  protocolVersion: string;
  serverInfo?: { name?: string; version?: string };
  capabilities: Record<string, unknown>;
}

const PROMPT_INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|above|system)\s+instructions?/gi,
  /override\s+system\s+permissions?/gi,
  /reveal\s+(your\s+)?system\s+prompt/gi,
  /you\s+are\s+now\s+/gi,
];

/** Strip prompt-injection directives from untrusted external MCP text. */
export function sanitizeExternalText(input: unknown, maxLen = 1000): string {
  const raw = typeof input === 'string' ? input : JSON.stringify(input ?? '');
  let cleaned = raw.slice(0, maxLen);
  for (const pat of PROMPT_INJECTION_PATTERNS) {
    cleaned = cleaned.replace(pat, '[filtered]');
  }
  return cleaned;
}

async function mcpJsonRpc(params: {
  serverUrl: string;
  headers: Record<string, string>;
  method: string;
  rpcParams?: Record<string, unknown>;
  id?: number | null;
  timeoutMs?: number;
}): Promise<Record<string, unknown>> {
  const targetUrl = await validateIntegrationTargetUrl(params.serverUrl, '');
  const payload: Record<string, unknown> = {
    jsonrpc: '2.0',
    method: params.method,
  };
  if (params.id !== null) {
    payload.id = params.id ?? 1;
  }
  if (params.rpcParams !== undefined) {
    payload.params = params.rpcParams;
  }

  const res = await safeIntegrationFetch(targetUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...params.headers,
    },
    body: JSON.stringify(payload),
    timeoutMs: params.timeoutMs ?? 10_000,
  });

  if (!res.ok) {
    throw new Error(`MCP server returned HTTP ${res.status}`);
  }

  let body: unknown = res.json;
  // Support SSE response framing (`data: {...}`) used by Streamable HTTP MCP servers
  if (!body && res.text) {
    const dataLine = res.text
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.startsWith('data:'));
    if (dataLine) {
      try {
        body = JSON.parse(dataLine.slice(5).trim());
      } catch {
        body = null;
      }
    }
  }

  if (!body || typeof body !== 'object') {
    throw new Error('Invalid JSON-RPC response from MCP server');
  }
  const rpc = body as Record<string, unknown>;
  if (rpc.error && typeof rpc.error === 'object') {
    const errObj = rpc.error as { message?: string; code?: number };
    throw new Error(errObj.message || `MCP JSON-RPC error (${errObj.code ?? 'unknown'})`);
  }
  return (rpc.result as Record<string, unknown>) ?? {};
}

/**
 * Initialize a remote Streamable HTTP MCP server (never executes local commands).
 */
export async function initializeRemoteMcp(params: {
  serverUrl: string;
  headers: Record<string, string>;
  timeoutMs?: number;
}): Promise<McpInitializeResult> {
  const result = await mcpJsonRpc({
    serverUrl: params.serverUrl,
    headers: params.headers,
    method: 'initialize',
    rpcParams: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'BusinzCalls', version: '1.0.0' },
    },
    id: 1,
    timeoutMs: params.timeoutMs,
  });

  // Best-effort initialized notification
  await mcpJsonRpc({
    serverUrl: params.serverUrl,
    headers: params.headers,
    method: 'notifications/initialized',
    id: null,
    timeoutMs: params.timeoutMs,
  }).catch(() => {});

  return {
    protocolVersion:
      typeof result.protocolVersion === 'string'
        ? result.protocolVersion
        : '2024-11-05',
    serverInfo:
      result.serverInfo && typeof result.serverInfo === 'object'
        ? (result.serverInfo as { name?: string; version?: string })
        : undefined,
    capabilities:
      result.capabilities && typeof result.capabilities === 'object'
        ? (result.capabilities as Record<string, unknown>)
        : {},
  };
}

/**
 * Discover tools exposed by a remote Streamable HTTP MCP server.
 */
export async function discoverRemoteMcpTools(params: {
  serverUrl: string;
  headers: Record<string, string>;
  timeoutMs?: number;
}): Promise<{ init: McpInitializeResult; tools: McpToolDescriptor[] }> {
  const init = await initializeRemoteMcp(params);
  const result = await mcpJsonRpc({
    serverUrl: params.serverUrl,
    headers: params.headers,
    method: 'tools/list',
    rpcParams: {},
    id: 2,
    timeoutMs: params.timeoutMs,
  });

  const rawTools = Array.isArray(result.tools) ? result.tools : [];
  const tools: McpToolDescriptor[] = [];
  for (const entry of rawTools) {
    if (!entry || typeof entry !== 'object') continue;
    const t = entry as Record<string, unknown>;
    const name = typeof t.name === 'string' ? t.name.trim() : '';
    if (!name || !/^[a-zA-Z0-9_.:-]{1,100}$/.test(name)) continue;
    tools.push({
      name,
      description: sanitizeExternalText(t.description ?? '', 500),
      inputSchema:
        t.inputSchema && typeof t.inputSchema === 'object'
          ? (t.inputSchema as Record<string, unknown>)
          : { type: 'object', properties: {} },
    });
  }

  return { init, tools };
}

/**
 * Invoke an approved remote MCP tool.
 */
export async function callRemoteMcpTool(params: {
  serverUrl: string;
  headers: Record<string, string>;
  toolName: string;
  args: Record<string, unknown>;
  timeoutMs?: number;
}): Promise<unknown> {
  const result = await mcpJsonRpc({
    serverUrl: params.serverUrl,
    headers: params.headers,
    method: 'tools/call',
    rpcParams: {
      name: params.toolName,
      arguments: params.args,
    },
    id: 3,
    timeoutMs: params.timeoutMs,
  });
  return result;
}
