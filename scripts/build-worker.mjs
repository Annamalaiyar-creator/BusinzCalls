import path from 'node:path';
import fs from 'node:fs';
import { rolldown } from 'rolldown';

const outFile = path.resolve(process.cwd(), 'dist/worker/ai-recovery-worker.cjs');
fs.mkdirSync(path.dirname(outFile), { recursive: true });

const bundle = await rolldown({
  input: path.resolve(process.cwd(), 'scripts/ai-recovery-worker.ts'),
  platform: 'node',
  external: ['pg', 'pg-native', /^node:/],
  resolve: {
    alias: {
      '@': path.resolve(process.cwd(), 'src'),
    },
  },
});

await bundle.write({
  file: outFile,
  format: 'cjs',
  sourcemap: false,
});
await bundle.close();

console.log(`Built standalone worker: ${outFile}`);
