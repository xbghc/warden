import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const cliEntry = path.resolve('packages/cli/dist/cli.cjs');
const cliStat = await stat(cliEntry).catch(() => undefined);
if (!cliStat?.isFile()) {
  throw new Error('Built CLI bundle not found at packages/cli/dist/cli.cjs. Run `pnpm build:cli` first.');
}

const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'warden-nvim-test-')));
const root = path.join(directory, 'project');
const dataDir = path.join(directory, 'data');
const configPath = path.join(directory, 'config.json');
const journal = path.join(directory, 'acp.jsonl');
const fixturePath = path.join(directory, 'fixture.json');

await mkdir(root, { recursive: true });
await mkdir(dataDir, { recursive: true });
await writeFile(path.join(root, 'README.md'), 'Baseline\n');

await writeFile(
  configPath,
  JSON.stringify({
    agent: 'acp',
    acpAgents: {
      fixture: {
        label: 'Test ACP Agent',
        command: process.execPath,
        args: [path.resolve('test/fixtures/acp-agent.mjs'), journal, 'workbench'],
      },
    },
    multiRunAgents: [
      { agent: 'fixture', label: 'Minimal', prompt: 'VARIANT_MINIMAL' },
      { agent: 'fixture', label: 'Thorough', prompt: 'VARIANT_THOROUGH' },
      { agent: 'fixture', label: 'Explorer', prompt: 'VARIANT_HOLD' },
    ],
  }),
);

// Stand-ins for d2 and its converter, so the suite sees a picture on machines that have neither.
const bin = path.join(directory, 'bin');
await mkdir(bin);
if (process.platform !== 'win32') {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const programs = {
    d2: `const text = require('node:fs').readFileSync(0, 'utf8');
if (text.includes('D2_FAILS')) { console.error('err: failed to compile -: -:2:1: unexpected text'); process.exit(1); }
process.stdout.write('<svg></svg>');`,
    'rsvg-convert': `require('node:fs').readFileSync(0); process.stdout.write(Buffer.from('${png}', 'base64'));`,
  };
  for (const [name, source] of Object.entries(programs)) {
    await writeFile(path.join(bin, name), `#!${process.execPath}\n${source}\n`);
    await chmod(path.join(bin, name), 0o755);
  }
}

await writeFile(
  fixturePath,
  JSON.stringify({
    root,
    configPath,
    journal,
    node: process.execPath,
    cli: cliEntry,
    pluginDir: path.resolve('packages/nvim'),
    suite: path.resolve('test/nvim/suite.lua'),
  }),
);

const nvimBin = process.env.NVIM_BIN || 'nvim';

try {
  await new Promise((resolve, reject) => {
    const child = spawn(nvimBin, ['--headless', '-u', 'NONE', '-i', 'NONE', '-n', '-c', "lua dofile(os.getenv('WARDEN_NVIM_SUITE'))"], {
      cwd: root,
      stdio: 'inherit',
      env: {
        ...process.env,
        ...(process.platform === 'win32' ? {} : { PATH: `${bin}:${process.env.PATH}` }),
        XDG_DATA_HOME: dataDir,
        WARDEN_NVIM_FIXTURE: fixturePath,
        WARDEN_NVIM_SUITE: path.resolve('test/nvim/suite.lua'),
      },
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (code === 0) resolve(undefined);
      else reject(new Error(`Neovim headless suite failed (code=${code}, signal=${signal})`));
    });
  });
  console.log('Neovim headless suite passed.');
} finally {
  await rm(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 }).catch(() => {});
}
