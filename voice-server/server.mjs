// Natural speech for Voice test, made entirely on this machine. The app
// starts this by itself and it stops with the app. Never contacts the network.
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { env } from '@huggingface/transformers';
import { KokoroTTS } from 'kokoro-js';

const PORT = 54871;
const MAX_BODY = 8192;

env.allowRemoteModels = false;
env.localModelPath = `${import.meta.dirname}/models/`;

// The app holds the other end of stdin, so this closes when the app does.
if (process.argv.includes('--child')) {
  process.stdin.on('end', () => process.exit()).resume();
}

let tts;
const MODEL = 'onnx-community/Kokoro-82M-v1.0-ONNX';
// The full file is about twice as fast here as the compact one.
const full = existsSync(`${env.localModelPath}${MODEL}/onnx/model.onnx`);
let queue = KokoroTTS.from_pretrained(MODEL, {
  dtype: full ? 'fp32' : 'q8',
  device: 'cpu',
}).then(async (loaded) => {
  tts = loaded;
  await tts.generate('Ready.', { voice: 'af_heart' });
});
queue.catch((err) => {
  console.error('[voice-server]', err);
  process.exit(1);
});

const server = createServer(async (req, res) => {
  const reply = (status, body, type = 'text/plain') =>
    res.writeHead(status, { 'Content-Type': type }).end(body);
  // The custom header stops other websites' pages from calling this; the
  // Host check stops DNS rebinding.
  if (
    req.headers.host !== `127.0.0.1:${PORT}` ||
    req.headers['x-callz-voice'] !== '1'
  )
    return reply(403, 'forbidden');
  if (req.method === 'GET') {
    await queue;
    return reply(200, 'ready');
  }
  try {
    let raw = '';
    for await (const chunk of req.setEncoding('utf8')) {
      raw += chunk;
      if (raw.length > MAX_BODY) return reply(413, 'too long');
    }
    const { text, voice } = JSON.parse(raw);
    // One at a time: parallel runs only slow each other down.
    const job = queue.then(async () => {
      if (res.destroyed) return; // The caller hung up or interrupted.
      const audio = await tts.generate(text, { voice });
      reply(200, Buffer.from(audio.toWav()), 'audio/wav');
    });
    queue = job.catch(() => {});
    await job;
  } catch (err) {
    console.error('[voice-server]', err);
    if (!res.headersSent) reply(400, 'could not speak');
  }
});

server.on('error', (err) => {
  // Usually another copy already running.
  console.error('[voice-server]', err.code);
  process.exit(1);
});
server.listen(PORT, '127.0.0.1');
