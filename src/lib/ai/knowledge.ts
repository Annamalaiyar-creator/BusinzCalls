import { query, withTenantTransaction } from '@/lib/db/pool';
import type { AiConfig } from './types';
import { chunkText } from './chunk';
import { embedTexts } from './embeddings';

export interface IngestResult {
  keywordOnly: boolean;
  embedError: unknown;
}

interface MatchRow {
  id: string;
  content: string;
}

export async function ingestDocument(
  accountId: string,
  config: Pick<AiConfig, 'embeddingsApiKey'>,
  documentId: string,
  content: string
): Promise<IngestResult> {
  const chunks = chunkText(content);

  let embeddings: number[][] | null = null;
  let embedError: unknown = null;
  if (config.embeddingsApiKey && chunks.length > 0) {
    try {
      embeddings = await embedTexts(config.embeddingsApiKey, chunks);
    } catch (err) {
      embedError = err;
    }
  }

  await withTenantTransaction({ accountId }, async (client) => {
    await client.query(
      `DELETE FROM public.ai_knowledge_chunks WHERE document_id = $1 AND account_id = $2`,
      [documentId, accountId]
    );

    for (let i = 0; i < chunks.length; i++) {
      await client.query(
        `INSERT INTO public.ai_knowledge_chunks (
           document_id, account_id, chunk_index, content, embedding
         ) VALUES ($1, $2, $3, $4, $5::double precision[])`,
        [
          documentId,
          accountId,
          i,
          chunks[i],
          embeddings ? embeddings[i] : null,
        ]
      );
    }
  });

  return { keywordOnly: embedError !== null, embedError };
}

export async function retrieveKnowledge(
  accountId: string,
  config: Pick<AiConfig, 'embeddingsApiKey'>,
  queryText: string,
  k = 5,
  opts?: { agentId?: string | null }
): Promise<string[]> {
  const q = queryText.trim();
  if (!q || k <= 0) return [];
  const agentId = opts?.agentId ?? null;

  const runDb = async <T extends { id: string; content: string } | { cnt: string }>(
    sql: string,
    params: unknown[]
  ) => {
    if (agentId) {
      return withTenantTransaction({ accountId }, (c) => c.query<T>(sql, params));
    }
    return query<T>(sql, params);
  };

  try {
    const countRes = await runDb<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.ai_knowledge_chunks WHERE account_id = $1`,
      [accountId]
    );
    if (!countRes.rows[0] || Number(countRes.rows[0].cnt) === 0) return [];
  } catch {
    return [];
  }

  const picked = new Map<string, string>();

  if (config.embeddingsApiKey) {
    try {
      const [queryEmbedding] = await embedTexts(config.embeddingsApiKey, [q]);
      if (queryEmbedding) {
        const { rows } = agentId
          ? await runDb<MatchRow>(
              `SELECT c.id, c.content
               FROM public.ai_knowledge_chunks c
               JOIN public.ai_knowledge_documents d ON d.id = c.document_id AND d.account_id = c.account_id
               WHERE c.account_id = $1
                 AND c.embedding IS NOT NULL
                 AND COALESCE(d.is_approved, true) = true
                 AND (
                   COALESCE(d.is_shared, true) = true
                   OR EXISTS (
                     SELECT 1 FROM public.ai_agent_knowledge_links l
                     WHERE l.account_id = $1 AND l.agent_id = $4 AND l.document_id = d.id
                   )
                 )
               ORDER BY public.cosine_similarity(c.embedding, $2::double precision[]) DESC
               LIMIT $3`,
              [accountId, queryEmbedding, k, agentId]
            )
          : await runDb<MatchRow>(
              `SELECT id, content
               FROM public.ai_knowledge_chunks
               WHERE account_id = $1 AND embedding IS NOT NULL
               ORDER BY public.cosine_similarity(embedding, $2::double precision[]) DESC
               LIMIT $3`,
              [accountId, queryEmbedding, k]
            );
        for (const row of rows) picked.set(row.id, row.content);
      }
    } catch (err) {
      console.error(
        '[ai knowledge] semantic retrieval failed, falling back to FTS:',
        err
      );
    }
  }

  if (picked.size < k) {
    try {
      const { rows } = agentId
        ? await runDb<MatchRow>(
            `SELECT c.id, c.content
             FROM public.ai_knowledge_chunks c
             JOIN public.ai_knowledge_documents d ON d.id = c.document_id AND d.account_id = c.account_id
             WHERE c.account_id = $1
               AND c.fts @@ plainto_tsquery('simple', $2)
               AND COALESCE(d.is_approved, true) = true
               AND (
                 COALESCE(d.is_shared, true) = true
                 OR EXISTS (
                   SELECT 1 FROM public.ai_agent_knowledge_links l
                   WHERE l.account_id = $1 AND l.agent_id = $4 AND l.document_id = d.id
                 )
               )
             ORDER BY ts_rank(c.fts, plainto_tsquery('simple', $2)) DESC
             LIMIT $3`,
            [accountId, q, k, agentId]
          )
        : await runDb<MatchRow>(
            `SELECT id, content
             FROM public.ai_knowledge_chunks
             WHERE account_id = $1
               AND fts @@ plainto_tsquery('simple', $2)
             ORDER BY ts_rank(fts, plainto_tsquery('simple', $2)) DESC
             LIMIT $3`,
            [accountId, q, k]
          );
      for (const row of rows) {
        if (picked.size >= k) break;
        if (!picked.has(row.id)) picked.set(row.id, row.content);
      }
    } catch (err) {
      console.error('[ai knowledge] lexical retrieval failed:', err);
    }
  }

  return Array.from(picked.values()).slice(0, k);
}
