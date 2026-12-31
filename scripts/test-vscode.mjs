import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { mkdtemp, mkdir, rm, writeFile, readFile, realpath, readdir } from 'node:fs/promises';
import { unzipSync } from 'fflate';
import { runTests } from '@vscode/test-electron';

// The extension derives its data folder from the path VS Code reports, which is the resolved one.
const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'warden-vscode-test-')));
const root = path.join(directory, 'project');
await mkdir(root);
try {
  await writeFile(path.join(root, 'README.md'), 'Baseline\n');
  process.env.XDG_DATA_HOME = path.join(directory, 'data');
  process.env.XDG_CONFIG_HOME = path.join(directory, 'config');
  const fixture = path.join(directory, 'fixture.json');
  await writeFile(
    fixture,
    JSON.stringify({
      root,
      node: process.execPath,
      cliArgs: ['--import', pathToFileURL(path.resolve('node_modules/tsx/dist/loader.mjs')).href, path.resolve('packages/cli/src/cli.ts')],
      agent: path.resolve('test/fixtures/acp-agent.mjs'),
      journal: path.join(directory, 'acp.jsonl'),
    }),
  );
  const manifest = JSON.parse(await readFile('packages/vscode/package.json', 'utf8'));
  const archive = unzipSync(await readFile(`packages/vscode/warden-${manifest.version}.vsix`));
  const unpacked = path.join(directory, 'vsix');
  for (const [name, bytes] of Object.entries(archive)) {
    if (!name.startsWith('extension/') || name.endsWith('/')) continue;
    const destination = path.resolve(unpacked, name);
    if (!destination.startsWith(`${unpacked}${path.sep}`)) throw new Error('Invalid VSIX path');
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, bytes);
  }
  let testFailure;
  await runTests({
    ...(process.env.VSCODE_EXECUTABLE_PATH
      ? { vscodeExecutablePath: process.env.VSCODE_EXECUTABLE_PATH }
      : { version: process.env.WARDEN_VSCODE_VERSION ?? '1.106.0' }),
    extensionDevelopmentPath: path.join(unpacked, 'extension'),
    extensionTestsPath: path.resolve('test/vscode/suite.cjs'),
    extensionTestsEnv: {
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      WARDEN_VSCODE_FIXTURE: fixture,
    },
    launchArgs: [
      root,
      '--no-sandbox',
      '--disable-gpu',
      '--disable-workspace-trust',
      '--skip-welcome',
      '--skip-release-notes',
      '--user-data-dir',
      path.join(directory, 'user'),
      '--extensions-dir',
      path.join(directory, 'extensions'),
      ...(process.env.WARDEN_VSCODE_HEADLESS ? ['--ozone-platform=headless'] : []),
    ],
  }).catch((error) => {
    testFailure = error;
  });
  let rendererLogs = 0;
  const inspectLogs = async (directory) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await inspectLogs(file);
      else if (entry.name === 'renderer.log' || entry.name === 'Warden.log') {
        if (entry.name === 'renderer.log') rendererLogs++;
        const log = await readFile(file, 'utf8');
        if (process.env.WARDEN_VSCODE_ARTIFACTS) {
          await mkdir(process.env.WARDEN_VSCODE_ARTIFACTS, { recursive: true });
          const name = `${path.basename(directory)}-${entry.name}`;
          await writeFile(path.join(process.env.WARDEN_VSCODE_ARTIFACTS, name), log);
        }
        if (testFailure && entry.name === 'Warden.log') {
          const lines = log.trim().split('\n');
          console.error('Warden diagnostics from the failed disposable extension host:');
          console.error(
            lines
              .filter((line) => line.includes('[error]'))
              .slice(-20)
              .join('\n'),
          );
          console.error(lines.slice(-20).join('\n'));
        }
        if (entry.name === 'renderer.log' && /TreeError \[warden\./.test(log)) throw new Error('Native Warden tree errors were reported in renderer.log');
      }
    }
  };
  try {
    await inspectLogs(path.join(directory, 'user', 'logs'));
  } catch (error) {
    if (!testFailure) throw error;
    console.error('Failed host log inspection:', error);
  }
  if (testFailure) throw testFailure;
  if (!rendererLogs) throw new Error('Renderer logs were not available for native tree verification');
} finally {
  await rm(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 }).catch((error) => {
    if (error?.code !== 'EBUSY' && error?.code !== 'EPERM' && error?.code !== 'ENOTEMPTY') throw error;
  });
}
