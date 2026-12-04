import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  embedTexts: vi.fn(),
  query: vi.fn(),
  withTenantTransaction: vi.fn(),
}));

vi.mock('./embeddings', () => ({
  embedTexts: h.embedTexts,
}));

vi.mock('@/lib/db/pool', () => ({
  query: h.query,
  withTenantTransaction: h.withTenantTransaction,
}));

import { retrieveKnowledge, ingestDocument } from './knowledge';

interface TxCall {
  sql: string;
  params: unknown[];
}

function makeTxState() {
  const calls: TxCall[] = [];
  const client = {
    query: vi.fn(async (sql: string, params: unknown[]) => {
      calls.push({ sql, params });
      return { rows: [] };
    }),
  };
  h.withTenantTransaction.mockImplementation(
    async (_ctx: unknown, fn: (c: typeof client) => Promise<unknown>) =>
      fn(client)
  );
  return { calls, client };
}

beforeEach(() => {
  h.embedTexts.mockReset();
  h.query.mockReset();
  h.withTenantTransaction.mockReset();
  h.embedTexts.mockImplementation(async (_key: string, inputs: string[]) =>
    inputs.map((_, i) => [i, i])
  );
});

describe('retrieveKnowledge', () => {
  it('returns [] for an empty query without touching the DB', async () => {
    expect(
      await retrieveKnowledge('acct', { embeddingsApiKey: null }, '  ')
    ).toEqual([]);
    expect(h.query).not.toHaveBeenCalled();
  });

  it('short-circuits (no embed, no retrieval) when the KB is empty', async () => {
    h.query.mockResolvedValueOnce({ rows: [{ cnt: '0' }] });
    const out = await retrieveKnowledge(
      'acct',
      { embeddingsApiKey: 'sk-x' },
      'q'
    );
    expect(out).toEqual([]);
    expect(h.embedTexts).not.toHaveBeenCalled();
    expect(h.query).toHaveBeenCalledTimes(1);
  });

  it('uses lexical FTS only when there is no embeddings key', async () => {
    h.query
      .mockResolvedValueOnce({ rows: [{ cnt: '5' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'f1', content: 'F1' }] });
    const out = await retrieveKnowledge(
      'acct',
      { embeddingsApiKey: null },
      'q'
    );
    expect(out).toEqual(['F1']);
    expect(h.query).toHaveBeenCalledTimes(2);
    expect(h.query.mock.calls[1][0]).toContain('plainto_tsquery');
    expect(h.embedTexts).not.toHaveBeenCalled();
  });

  it('uses semantic search when an embeddings key is present', async () => {
    h.query
      .mockResolvedValueOnce({ rows: [{ cnt: '5' }] })
      .mockResolvedValueOnce({
        rows: [
          { id: 's1', content: 'S1' },
          { id: 's2', content: 'S2' },
          { id: 's3', content: 'S3' },
        ],
      });
    const out = await retrieveKnowledge(
      'acct',
      { embeddingsApiKey: 'sk-x' },
      'q',
      3
    );
    expect(out).toEqual(['S1', 'S2', 'S3']);
    expect(h.embedTexts).toHaveBeenCalledTimes(1);
    expect(h.query).toHaveBeenCalledTimes(2);
    expect(h.query.mock.calls[1][0]).toContain('cosine_similarity');
  });

  it('tops up with FTS and dedupes when semantic is short', async () => {
    h.query
      .mockResolvedValueOnce({ rows: [{ cnt: '5' }] })
      .mockResolvedValueOnce({
        rows: [
          { id: 's1', content: 'S1' },
          { id: 's2', content: 'S2' },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          { id: 's2', content: 'S2-dup' },
          { id: 'f1', content: 'F1' },
        ],
      });
    const out = await retrieveKnowledge(
      'acct',
      { embeddingsApiKey: 'sk-x' },
      'q',
      3
    );
    expect(out).toEqual(['S1', 'S2', 'F1']);
    expect(h.query).toHaveBeenCalledTimes(3);
  });
});

describe('ingestDocument', () => {
  it('embeds chunks when a key is present', async () => {
    const { calls } = makeTxState();
    const result = await ingestDocument(
      'acct',
      { embeddingsApiKey: 'sk-x' },
      'doc-1',
      'hello world'
    );
    expect(result).toEqual({ keywordOnly: false, embedError: null });
    expect(h.embedTexts).toHaveBeenCalledTimes(1);
    expect(calls[0].sql).toContain('DELETE FROM public.ai_knowledge_chunks');
    expect(calls[1].sql).toContain('INSERT INTO public.ai_knowledge_chunks');
    expect(calls[1].params[1]).toBe('acct');
    expect(calls[1].params[4]).toEqual([0, 0]);
  });

  it('stores chunks without embeddings when there is no key', async () => {
    const { calls } = makeTxState();
    await ingestDocument(
      'acct',
      { embeddingsApiKey: null },
      'doc-1',
      'hello world'
    );
    expect(h.embedTexts).not.toHaveBeenCalled();
    expect(calls[1].params[4]).toBeNull();
  });

  it('deletes existing chunks and inserts nothing for empty content', async () => {
    const { calls } = makeTxState();
    await ingestDocument(
      'acct',
      { embeddingsApiKey: 'sk-x' },
      'doc-1',
      '   '
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toContain('DELETE FROM public.ai_knowledge_chunks');
    expect(h.embedTexts).not.toHaveBeenCalled();
  });

  it('reports keyword-only success when embedding fails', async () => {
    const { calls } = makeTxState();
    const embedError = new Error('rate limited');
    h.embedTexts.mockRejectedValueOnce(embedError);
    const result = await ingestDocument(
      'acct',
      { embeddingsApiKey: 'sk-x' },
      'doc-1',
      'hello world'
    );
    expect(result).toEqual({ keywordOnly: true, embedError });
    expect(calls).toHaveLength(2);
    expect(calls[1].params[4]).toBeNull();
  });

  it('propagates transaction insert errors without swallowing them', async () => {
    makeTxState();
    h.withTenantTransaction.mockRejectedValueOnce(new Error('insert failed'));
    await expect(
      ingestDocument(
        'acct',
        { embeddingsApiKey: null },
        'doc-1',
        'hello world'
      )
    ).rejects.toThrow('insert failed');
  });
});
