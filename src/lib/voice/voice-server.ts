import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { localAiAllowed } from '@/lib/ai/providers/openai-compatible';

const ORIGIN = 'http://127.0.0.1:54871';
const HEADERS = { 'X-Callz-Voice': '1' };
const START_TIMEOUT_MS = 20_000;

// Kept across dev reloads so a reload doesn't start a second copy.
const shared = globalThis as typeof globalThis & {
  __callzVoiceServer?: ChildProcess;
};

const folder = () =>
  path.join(/* turbopackIgnore: true */ process.cwd(), 'voice-server');

/** Installed here, and the operator allows AI on this machine. */
export function naturalVoiceInstalled(): boolean {
  return (
    localAiAllowed() &&
    existsSync(path.join(folder(), 'node_modules', 'kokoro-js')) &&
    existsSync(path.join(folder(), 'models'))
  );
}

/** Start the voice server if it isn't running; resolves once it can speak. */
export async function ensureVoiceServer(): Promise<void> {
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    const res = await fetch(ORIGIN, {
      headers: HEADERS,
      signal: AbortSignal.timeout(START_TIMEOUT_MS),
    }).catch(() => null);
    if (res?.ok) return;
    if (res || Date.now() > deadline)
      throw new Error('voice server did not start');
    const running = shared.__callzVoiceServer;
    if (!running || running.exitCode !== null || running.signalCode !== null) {
      const child = spawn(process.execPath, ['server.mjs', '--child'], {
        cwd: folder(),
        // None of the app's secrets.
        env: { PATH: process.env.PATH, NODE_ENV: 'production' },
        stdio: ['pipe', 'ignore', 'inherit'],
      });
      child.on('error', (err) => console.error('[voice-server]', err));
      shared.__callzVoiceServer = child;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function request(text: string, voice: string, signal: AbortSignal) {
  return fetch(ORIGIN, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({ text, voice }),
    signal,
  });
}

export async function synthesize(
  text: string,
  voice: string,
  signal: AbortSignal
): Promise<ArrayBuffer> {
  let res: Response;
  try {
    res = await request(text, voice, signal);
  } catch (err) {
    if (signal.aborted) throw err;
    await ensureVoiceServer();
    res = await request(text, voice, signal);
  }
  if (!res.ok) throw new Error(`voice server: HTTP ${res.status}`);
  return res.arrayBuffer();
}
