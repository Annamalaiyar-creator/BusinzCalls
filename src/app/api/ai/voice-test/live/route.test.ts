import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  answer: vi.fn(),
  speech: vi.fn(),
  knowledge: vi.fn(),
}));
vi.mock('@/lib/voice/answer-stream', async (orig) => ({
  ...(await orig<typeof import('@/lib/voice/answer-stream')>()),
  answerStream: m.answer,
}));
vi.mock('@/lib/voice/speech-response', () => ({ speechResponse: m.speech }));
vi.mock('@/lib/ai/knowledge', () => ({ retrieveKnowledge: m.knowledge }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => 'db' }));

import { LIVE_SESSION_MS, createLiveSession } from '@/lib/voice/live-session';
import { localTestConfig } from '@/lib/voice/local-model';
import { POST } from './route';
import { POST as SPEECH } from './speech/route';

const open = (hasKnowledge = false) =>
  createLiveSession({
    userId: 'u',
    accountId: 'acct',
    config: localTestConfig(null),
    hasKnowledge,
  });
const request = (token?: string) =>
  new Request('http://x/', {
    method: 'POST',
    headers: token ? { 'x-callz-live': token } : {},
    body: JSON.stringify({
      messages: [{ role: 'user', content: 'Can I cancel?' }],
      model: 'other:cloud',
    }),
  });

beforeEach(() => {
  m.answer.mockReturnValue(new Response('ok'));
  m.speech.mockResolvedValue(new Response('ok'));
  m.knowledge.mockResolvedValue(['k']);
});
afterEach(() => vi.useRealTimers());

it.each([undefined, '', 'guess'])('refuses the token %j', async (token) => {
  expect((await POST(request(token))).status).toBe(401);
  expect((await SPEECH(request(token))).status).toBe(401);
  expect(m.answer).not.toHaveBeenCalled();
  expect(m.speech).not.toHaveBeenCalled();
});

it('expires', async () => {
  vi.useFakeTimers();
  const token = open();
  expect((await POST(request(token))).status).toBe(200);
  vi.advanceTimersByTime(LIVE_SESSION_MS + 1);
  expect((await POST(request(token))).status).toBe(401);
});

it('answers with the local model only, whatever is asked for', async () => {
  await POST(request(open()));
  expect(m.answer.mock.calls[0][0].config).toEqual(localTestConfig(null));
  expect(m.knowledge).not.toHaveBeenCalled();
});

it('looks up knowledge for the session account when there is some', async () => {
  await POST(request(open(true)));
  expect(m.knowledge.mock.calls[0].slice(0, 2)).toEqual(['db', 'acct']);
  expect(m.answer.mock.calls[0][0].knowledge).toEqual(['k']);
});

it('speaks for the session user', async () => {
  await SPEECH(request(open()));
  expect(m.speech.mock.calls[0][1]).toBe('u');
});

it('passes on typed business details, bounded', async () => {
  const req = new Request('http://x/', {
    method: 'POST',
    headers: { 'x-callz-live': open() },
    body: JSON.stringify({
      messages: [{ role: 'user', content: 'Hours?' }],
      business_info: `  Open 9 to 5. ${'x'.repeat(9000)}`,
    }),
  });
  await POST(req);
  const { facts } = m.answer.mock.calls[0][0];
  expect(facts).toMatch(/^Open 9 to 5\./);
  expect(facts).toHaveLength(6000);
});
