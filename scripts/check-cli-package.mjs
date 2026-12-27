import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cliDir = join(root, 'packages', 'cli');
const expected = JSON.parse(readFileSync(join(cliDir, 'package.json'), 'utf8'));
const temporary = mkdtempSync(join(tmpdir(), 'warden-cli-package-'));

function unpackTgz(tarballPath, destination) {
  const tar = gunzipSync(readFileSync(tarballPath));
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const entryPath = prefix ? `${prefix}/${name}` : name;
    const sizeRaw = header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
    const size = Number.parseInt(sizeRaw || '0', 8);
    const type = header[156];
    const dataStart = offset + 512;
    if (type === 53) {
      mkdirSync(join(destination, entryPath), { recursive: true });
    } else if (type === 0 || type === 48) {
      const target = join(destination, entryPath);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, tar.subarray(dataStart, dataStart + size));
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
}

const npmCli = [
  process.env.npm_execpath?.endsWith('npm-cli.js') ? process.env.npm_execpath : undefined,
  join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
].find((candidate) => candidate && existsSync(candidate));

function packCli() {
  const packEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'npm_config_dry_run'));
  if (npmCli) {
    return execFileSync(process.execPath, [npmCli, 'pack', '--json', '--ignore-scripts', '--pack-destination', temporary], {
      cwd: cliDir,
      env: packEnv,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    });
  }
  return execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', temporary], {
    cwd: cliDir,
    env: packEnv,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  });
}

function runProcess(args, options = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.once('error', rejectRun);
    child.once('close', (code) => resolveRun({ code, stdout, stderr }));
    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
}

try {
  // npm 12 keys pack output by package name; earlier npm versions return an array.
  const parsed = JSON.parse(packCli());
  const packs = Array.isArray(parsed) ? parsed : Object.values(parsed);
  assert.equal(packs.length, 1, 'The CLI smoke check must pack exactly one artifact.');
  const [packed] = packs;
  const paths = new Set(packed.files.map((file) => file.path));

  assert(paths.has('package.json'), 'The npm tarball must contain package.json.');
  assert(paths.has('dist/cli.cjs'), 'The npm tarball must contain dist/cli.cjs.');
  assert(paths.has('README.md'), 'The npm tarball must contain README.md.');
  assert(paths.has('LICENSE'), 'The npm tarball must contain LICENSE.');
  assert(![...paths].some((entry) => entry.startsWith('src/') || entry.startsWith('node_modules/')), 'The npm tarball must not ship unbundled sources.');
  assert(![...paths].some((entry) => entry.endsWith('.node')), 'The npm tarball must not contain native addons.');

  const unpackDir = join(temporary, 'unpacked');
  mkdirSync(unpackDir);
  unpackTgz(join(temporary, packed.filename), unpackDir);

  const packageRoot = join(unpackDir, 'package');
  const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
  assert.equal(manifest.name, '@xbghc/warden');
  assert.equal(manifest.version, expected.version);
  assert.equal(manifest.dependencies, undefined, 'The bundled CLI package must have zero runtime dependencies.');
  assert(!readFileSync(join(packageRoot, 'dist', 'cli.cjs'), 'utf8').includes('workspace:*'));

  const cliEntry = join(packageRoot, 'dist', 'cli.cjs');
  const fixtureDir = join(temporary, 'project');
  const stateDir = join(temporary, 'xdg-data');
  const configFile = join(temporary, 'config.json');
  const journalFile = join(temporary, 'acp-journal.jsonl');
  mkdirSync(fixtureDir);
  mkdirSync(stateDir);
  writeFileSync(join(fixtureDir, 'README.md'), 'Baseline\n');
  writeFileSync(
    configFile,
    JSON.stringify({
      agent: 'acp',
      acpAgents: {
        fixture: {
          command: process.execPath,
          args: [join(root, 'test', 'fixtures', 'acp-agent.mjs'), journalFile, 'workbench'],
        },
      },
    }),
  );

  const env = { ...process.env, XDG_DATA_HOME: stateDir, NO_COLOR: '1' };

  const versionResult = await runProcess([cliEntry, '--version'], { cwd: fixtureDir, env });
  assert.equal(versionResult.code, 0, versionResult.stderr);
  assert.equal(versionResult.stdout.trim(), expected.version);

  const checkResult = await runProcess([cliEntry, 'check', '--config', configFile], { cwd: fixtureDir, env });
  assert.equal(checkResult.code, 0, checkResult.stderr);
  assert(checkResult.stdout.includes('Ready: ACP profile'), `Unexpected check output: ${checkResult.stdout}`);

  // Default detached CLI launch: returns 0 immediately while background worker submits edits to disk.
  const runResult = await runProcess([cliEntry, 'run', '--json', '--config', configFile, '--title', 'Smoke edit', 'Rename the greeting'], {
    cwd: fixtureDir,
    env,
  });
  assert.equal(runResult.code, 0, `Packaged CLI task launch failed:\nSTDOUT:\n${runResult.stdout}\nSTDERR:\n${runResult.stderr}`);
  const launched = JSON.parse(runResult.stdout);
  assert.equal(launched.title, 'Smoke edit');

  const deadline = Date.now() + 20_000;
  let readyTask;
  while (Date.now() < deadline) {
    const polled = await runProcess([cliEntry, 'list', '--json'], { cwd: fixtureDir, env });
    assert.equal(polled.code, 0, polled.stderr);
    const items = JSON.parse(polled.stdout).tasks;
    if (items[0]?.phase === 'review') {
      readyTask = items[0];
      break;
    }
    await new Promise((resolveRun) => setTimeout(resolveRun, 40));
  }
  assert(readyTask, 'Detached packaged CLI worker did not reach Ready for Review in time.');
  assert.equal(readFileSync(join(fixtureDir, 'README.md'), 'utf8'), 'Baseline\n', 'Files must remain untouched until warden accept.');

  const diffResult = await runProcess([cliEntry, 'diff', launched.shortId], { cwd: fixtureDir, env });
  assert.equal(diffResult.code, 0, diffResult.stderr);
  assert(diffResult.stdout.includes('+Proposed'), `Unexpected diff output: ${diffResult.stdout}`);

  const acceptResult = await runProcess([cliEntry, 'accept', launched.shortId], { cwd: fixtureDir, env });
  assert.equal(acceptResult.code, 0, acceptResult.stderr);
  assert.equal(readFileSync(join(fixtureDir, 'README.md'), 'utf8'), 'Proposed\n');
  assert.equal(readFileSync(join(fixtureDir, 'notes', 'new.txt'), 'utf8'), 'New\n');

  const listResult = await runProcess([cliEntry, 'list', '--json'], { cwd: fixtureDir, env });
  assert.equal(listResult.code, 0, listResult.stderr);
  const listed = JSON.parse(listResult.stdout);
  assert.equal(listed.tasks.length, 1);
  assert.equal(listed.tasks[0].status, 'applied');
  assert.equal(listed.tasks[0].title, 'Smoke edit');

  console.log(`CLI tarball checked: ${manifest.name} ${manifest.version}; isolated ACP task loop passed.`);
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
