import esbuild from 'esbuild';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function main() {
  const root = path.resolve(__dirname, '..');
  const outDir = path.join(root, 'dist-server');
  fs.mkdirSync(outDir, { recursive: true });

  await esbuild.build({
    entryPoints: [path.join(root, 'server', 'index.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    outfile: path.join(outDir, 'index.cjs'),
    sourcemap: false,
    logLevel: 'info',
    supported: {
      'top-level-await': false,
    },
  });
}

main().catch((err) => {
  console.error('Server build failed:', err);
  process.exit(1);
});
