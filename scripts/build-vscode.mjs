import { build } from 'tsup';
import { cp, readFile } from 'node:fs/promises';

const pkg = JSON.parse(await readFile('packages/vscode/package.json', 'utf8'));
await build({
  config: false,
  entry: { extension: 'packages/vscode/src/extension.ts' },
  format: ['cjs'],
  platform: 'node',
  target: 'node20',
  outDir: 'packages/vscode/dist',
  clean: true,
  bundle: true,
  sourcemap: true,
  splitting: false,
  external: ['vscode'],
  noExternal: [/^@warden\//],
  define: { __WARDEN_VERSION__: JSON.stringify(pkg.version) },
});
await build({
  config: false,
  entry: { webview: 'packages/vscode/src/webview/client.ts', plan: 'packages/vscode/src/webview/plan.ts' },
  format: ['iife'],
  platform: 'browser',
  target: 'es2022',
  outDir: 'packages/vscode/dist',
  clean: false,
  bundle: true,
  sourcemap: false,
  splitting: false,
  outExtension: () => ({ js: '.js' }),
});
await cp('packages/vscode/src/webview/styles.css', 'packages/vscode/dist/webview.css');
await cp('packages/vscode/src/webview/plan.css', 'packages/vscode/dist/plan.css');
await cp('LICENSE', 'packages/vscode/LICENSE');
