import { extractTemplateVariables } from '@/lib/whatsapp/template-validators';
import type { MessageTemplate } from '@/types';

export function renderTemplateBody(body: string, params: string[]): string {
  const keys = extractTemplateVariables(body);
  return body.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (match, key: string) => {
    const idx = keys.indexOf(key);
    return (idx >= 0 ? params[idx] : undefined) ?? match;
  });
}

export function templateBodyParams(
  templateParams?: string[] | null,
  templateMessageParams?: unknown
): string[] {
  const structured =
    templateMessageParams &&
    typeof templateMessageParams === 'object' &&
    Array.isArray((templateMessageParams as { body?: unknown }).body)
      ? ((templateMessageParams as { body: unknown[] }).body.filter(
          (v): v is string => typeof v === 'string'
        ) as string[])
      : null;

  if (structured && structured.length > 0) return structured;
  return Array.isArray(templateParams) ? templateParams : [];
}

export function templateContentText(
  row: MessageTemplate | null,
  params: string[],
  callerText?: string | null
): string | null {
  if (callerText) return callerText;
  if (!row?.body_text) return null;
  return renderTemplateBody(row.body_text, params);
}

export function templateHeaderMediaUrl(
  row: MessageTemplate | null,
  templateMessageParams?: unknown
): string | null {
  if (!row?.header_type || row.header_type === 'text') return null;
  const params =
    templateMessageParams && typeof templateMessageParams === 'object'
      ? (templateMessageParams as {
          headerMediaUrl?: unknown;
          headerMediaId?: unknown;
        })
      : {};
  if (typeof params.headerMediaUrl === 'string' && params.headerMediaUrl) {
    return params.headerMediaUrl;
  }
  if (typeof params.headerMediaId === 'string' && params.headerMediaId) {
    return null;
  }
  return row.header_media_url || null;
}
