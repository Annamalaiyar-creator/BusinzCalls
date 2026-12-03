import { beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  requireRole: vi.fn(),
  installed: vi.fn(),
  ensure: vi.fn(),
  synthesize: vi.fn(),
}));
vi.mock('@/lib/auth/account', () => ({
  requireRole: m.requireRole,
  toErrorResponse: () => new Response(null, { status: 403 }),
}));
vi.mock('@/lib/voice/voice-server', () => ({
  naturalVoiceInstalled: m.installed,
  ensureVoiceServer: m.ensure,
  synthesize: m.synthesize,
}));
import { GET, POST } from './route';

const post = (body: unknown) =>
  POST(
    new Request('http://x/', { method: 'POST', body: JSON.stringify(body) })
  );

beforeEach(() => {
  m.requireRole.mockResolvedValue({ userId: 'u' });
  m.installed.mockReturnValue(true);
  m.ensure.mockResolvedValue(undefined);
  m.synthesize.mockResolvedValue(new ArrayBuffer(8));
});

it('speaks with an allowed voice', async () => {
  const res = await post({ text: ' Hi. ', voice: 'af_heart' });
  expect(res.headers.get('content-type')).toBe('audio/wav');
  expect(m.synthesize.mock.calls[0].slice(0, 2)).toEqual(['Hi.', 'af_heart']);
});

it.each([
  { text: 'Hi', voice: '../../etc' },
  { text: '  ', voice: 'af_heart' },
  { text: 'x'.repeat(401), voice: 'af_heart' },
  null,
])('refuses bad input %#', async (body) => {
  expect((await post(body)).status).toBe(400);
  expect(m.synthesize).not.toHaveBeenCalled();
});

it('does nothing where it is not installed or allowed', async () => {
  m.installed.mockReturnValue(false);
  expect((await post({ text: 'Hi', voice: 'af_heart' })).status).toBe(404);
  expect(await (await GET()).json()).toEqual({ available: false });
  expect(m.ensure).not.toHaveBeenCalled();
});

it('reports failures instead of throwing', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  m.ensure.mockRejectedValue(new Error('x'));
  m.synthesize.mockRejectedValue(new Error('x'));
  expect(await (await GET()).json()).toEqual({ available: false });
  expect((await post({ text: 'Hi', voice: 'af_heart' })).status).toBe(502);
});

it('needs the agent role', async () => {
  m.requireRole.mockRejectedValue(new Error('no'));
  expect((await post({ text: 'Hi', voice: 'af_heart' })).status).toBe(403);
  expect((await GET()).status).toBe(403);
});
