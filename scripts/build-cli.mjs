import { chmod, cp, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'tsup';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(await readFile(join(root, 'packages', 'cli', 'package.json'), 'utf8'));
await build({
  config: false,
  entry: { cli: join(root, 'packages', 'cli', 'src', 'cli.ts') },
  format: ['cjs'],
  platform: 'node',
  target: 'node20',
  outDir: join(root, 'packages', 'cli', 'dist'),
  clean: true,
  bundle: true,
  sourcemap: false,
  splitting: false,
  noExternal: [/.*/],
  outExtension: () => ({ js: '.cjs' }),
  banner: { js: '#!/usr/bin/env node' },
  define: { __WARDEN_VERSION__: JSON.stringify(pkg.version) },
});
await chmod(join(root, 'packages', 'cli', 'dist', 'cli.cjs'), 0o755);
await cp(join(root, 'LICENSE'), join(root, 'packages', 'cli', 'LICENSE'));
