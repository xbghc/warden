import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';

const integrationFiles = ['test/**/*.test.ts'];

export default defineConfig({
  // Task Chat components import through the webview's alias; a rendered test needs it too.
  resolve: { alias: { '@': fileURLToPath(new URL('./packages/webview/src', import.meta.url)) } },
  esbuild: { jsx: 'automatic' },
  test: {
    environment: 'node',
    setupFiles: ['test/setup.ts'],
    // Integration files start agent processes and local servers. Serialize Windows and
    // Intel macOS files so fixtures do not compete for process startup and disk access.
    maxWorkers: process.platform === 'win32' || (process.platform === 'darwin' && process.arch === 'x64') ? 1 : undefined,
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['packages/engine/src/**/*.test.ts', 'packages/shared/src/**/*.test.ts', 'packages/webview/src/**/*.test.{ts,tsx}'],
          exclude: [...configDefaults.exclude, ...integrationFiles],
          testTimeout: 5000,
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: integrationFiles,
          testTimeout: 30000,
          hookTimeout: 30000,
        },
      },
    ],
  },
});
