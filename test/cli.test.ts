import { spawn } from 'node:child_process';
import http from 'node:http';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { drainInProcessCliWorkers, runCli } from '../packages/cli/src/index.js';

const fixtureAgent = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));
const cliEntryTs = fileURLToPath(new URL('../packages/cli/src/cli.ts', import.meta.url));
const tsxImportUrl = pathToFileURL(fileURLToPath(new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url))).href;

let tempRoot: string;
let projectDir: string;
let homeDir: string;
let dataDir: string;
let configPath: string;
let journalPath: string;
let originalXdgData: string | undefined;

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'warden-cli-test-'));
  projectDir = path.join(tempRoot, 'project');
  homeDir = path.join(tempRoot, 'home');
  dataDir = path.join(tempRoot, 'xdg-data');
  configPath = path.join(tempRoot, 'config.json');
  journalPath = path.join(tempRoot, 'acp-journal.jsonl');
  await mkdir(projectDir, { recursive: true });
  await mkdir(homeDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  originalXdgData = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = dataDir;

  await writeFile(
    configPath,
    JSON.stringify({
      agent: 'acp',
      acpAgents: {
        fixture: {
          label: 'Fixture ACP',
          command: process.execPath,
          args: [fixtureAgent, journalPath, 'workbench'],
        },
      },
    }),
  );
});

afterEach(async () => {
  await drainInProcessCliWorkers();
  if (originalXdgData === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = originalXdgData;
  await rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function invokeCli(
  argv: string[],
  options: {
    client?: () => Anthropic;
    entryArgs?: readonly string[];
    isTTY?: boolean;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdin = new PassThrough();
  const stdoutStream = new PassThrough();
  const stderrStream = new PassThrough();
  let stdout = '';
  let stderr = '';

  stdoutStream.setEncoding('utf8');
  stderrStream.setEncoding('utf8');
  stdoutStream.on('data', (chunk) => {
    stdout += chunk;
  });
  stderrStream.on('data', (chunk) => {
    stderr += chunk;
  });
  stdin.end();

  const code = await runCli(argv, {
    stdin,
    stdout: stdoutStream,
    stderr: stderrStream,
    isTTY: options.isTTY ?? false,
    cwd: projectDir,
    homeDir,
    env: { ...process.env, XDG_DATA_HOME: dataDir, NO_COLOR: '1', ...options.env },
    ...(options.client ? { client: options.client } : {}),
    ...(options.entryArgs ? { entryArgs: options.entryArgs } : {}),
  });
  return { code, stdout, stderr };
}

describe('Warden stateless non-interactive CLI integration', () => {
  it('verifies ACP agent readiness with warden check', async () => {
    const ok = await invokeCli(['check', '--config', configPath]);
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain('Ready: ACP profile "Fixture ACP" (fixture) connected.');

    const authConfig = path.join(tempRoot, 'auth-config.json');
    await writeFile(
      authConfig,
      JSON.stringify({
        agent: 'acp',
        acpAgents: {
          locked: {
            label: 'Locked Agent',
            command: process.execPath,
            args: [fixtureAgent, journalPath, 'auth'],
          },
        },
      }),
    );
    const locked = await invokeCli(['check', '--config', authConfig]);
    expect(locked.code).toBe(1);
    expect(locked.stderr).toContain('Authentication required for "Locked Agent"');
  });

  it('exits immediately by default, persists submissions for diff/comment/accept/reject, and requires zero model calls on accept', async () => {
    await writeFile(path.join(projectDir, 'README.md'), 'Baseline\n');

    // Default detached run returns task ID immediately; background worker populates submission.
    const toReject = await invokeCli(['run', '--json', '--config', configPath, 'Rename the greeting']);
    expect(toReject.code).toBe(0);
    const startedReject = JSON.parse(toReject.stdout) as { taskId: string; phase: string };
    expect(startedReject.phase).toBe('running');

    await vi.waitFor(async () => {
      const listRes = JSON.parse((await invokeCli(['list', '--json'])).stdout) as { tasks: Array<{ id: string; phase: string }> };
      expect(listRes.tasks.find((t) => t.id === startedReject.taskId)?.phase).toBe('review');
    });

    const rejected = await invokeCli(['reject', startedReject.taskId.slice(0, 8)]);
    expect(rejected.code).toBe(0);
    expect(rejected.stdout).toContain('discarded; nothing was written to your files.');
    expect(await readFile(path.join(projectDir, 'README.md'), 'utf8')).toBe('Baseline\n');
    expect((JSON.parse((await invokeCli(['list', '--json'])).stdout) as { tasks: unknown[] }).tasks).toHaveLength(0);

    // Synchronous --wait run followed by stateless diff, stateless comment revision, and atomic accept.
    const run = await invokeCli(['run', '--wait', '--config', configPath, 'Rename the greeting']);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('Ready for Review · 2 files');
    expect(run.stdout).toContain('Change the greeting');
    expect(run.stdout).toContain('-Baseline');
    expect(run.stdout).toContain('+Proposed');
    // Files are still untouched while waiting for review!
    expect(await readFile(path.join(projectDir, 'README.md'), 'utf8')).toBe('Baseline\n');

    const listedBefore = JSON.parse((await invokeCli(['list', '--json'])).stdout) as {
      tasks: Array<{ id: string; phase: string; summary?: string }>;
    };
    expect(listedBefore.tasks).toHaveLength(1);
    expect(listedBefore.tasks[0]?.phase).toBe('review');
    const shortId = listedBefore.tasks[0]!.id.slice(0, 8);

    const diffView = await invokeCli(['diff', shortId]);
    expect(diffView.code).toBe(0);
    expect(diffView.stdout).toContain('+Proposed');
    expect(diffView.stdout).toContain('+New');

    // Stateless revision via warden comment (with inline file & line anchor)
    const revised = await invokeCli(['comment', '--wait', '--config', configPath, '--file', 'notes/new.txt', '--line', '1', shortId, 'Revise note']);
    expect(revised.code).toBe(0);
    expect(revised.stdout).toContain('Revised note from queued comment');
    expect(revised.stdout).toContain('+Revised note');

    // Accept applies directly from disk without needing --config or any model process!
    const accepted = await invokeCli(['accept']);
    expect(accepted.code).toBe(0);
    expect(accepted.stdout).toContain('Applied (2 files written).');

    expect(await readFile(path.join(projectDir, 'README.md'), 'utf8')).toBe('Proposed\n');
    expect(await readFile(path.join(projectDir, 'notes', 'new.txt'), 'utf8')).toBe('Revised note\n');

    const listedAfter = JSON.parse((await invokeCli(['list', '--json'])).stdout) as {
      tasks: Array<{ id: string; title: string; status: string; phase: string }>;
    };
    expect(listedAfter.tasks).toHaveLength(1);
    expect(listedAfter.tasks[0]?.status).toBe('applied');
    expect(listedAfter.tasks[0]?.phase).toBe('applied');
    expect(listedAfter.tasks[0]?.title).toBe('Rename the greeting');
  });

  it('spawns a real OS detached worker process, stops it across processes via warden stop, and reconciles crashed workers', async () => {
    await writeFile(path.join(projectDir, 'README.md'), 'Baseline\n');
    const realEntryArgs = ['--import', tsxImportUrl, cliEntryTs];

    // 1. Real detached background task stopped via `warden stop` from a second CLI invocation.
    const started = await invokeCli(['run', '--json', '--config', configPath, 'Hold task'], { entryArgs: realEntryArgs });
    expect(started.code).toBe(0);
    const { taskId } = JSON.parse(started.stdout) as { taskId: string };

    const stopped = await invokeCli(['stop', taskId.slice(0, 8)]);
    expect(stopped.code).toBe(0);
    expect(stopped.stdout).toContain(`Stopped task ${taskId.slice(0, 8)}`);

    const afterStop = JSON.parse((await invokeCli(['list', '--json'])).stdout) as {
      tasks: Array<{ id: string; phase: string }>;
    };
    expect(afterStop.tasks.find((t) => t.id === taskId)?.phase).toBe('stopped');
    await invokeCli(['delete', taskId.slice(0, 8)]);

    // 2. Real detached worker killed abruptly with SIGKILL is automatically reconciled as 'failed' by RunStore.loadReconciled.
    const doomed = await invokeCli(['run', '--json', '--config', configPath, 'Hold task'], { entryArgs: realEntryArgs });
    expect(doomed.code).toBe(0);
    const doomedId = (JSON.parse(doomed.stdout) as { taskId: string }).taskId;

    // Spawn a short-lived dummy process that exits immediately, stamp its exited PID into the run file, and verify reconciliation.
    const dummy = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    const exitedPid = dummy.pid!;
    await new Promise<void>((resolve) => dummy.once('exit', () => resolve()));

    // First stop the real held worker cleanly, then simulate an abruptly crashed running worker record with exitedPid.
    await invokeCli(['stop', doomedId]);
    const runsDirFiles = await (await import('node:fs/promises')).readdir(dataDir);
    const hashedDir = path.join(dataDir, 'warden', (await (await import('node:fs/promises')).readdir(path.join(dataDir, 'warden')))[0]!);
    const runFile = path.join(hashedDir, 'runs', `${doomedId}.json`);
    const savedRun = JSON.parse(await readFile(runFile, 'utf8')) as {
      candidates: Array<{ phase: string; worker?: { pid: number; startedAt: string; token: string } }>;
    };
    savedRun.candidates[0]!.phase = 'running';
    savedRun.candidates[0]!.worker = { pid: exitedPid, startedAt: new Date().toISOString(), token: 'dead-token' };
    await writeFile(runFile, JSON.stringify(savedRun, null, 2));

    expect(runsDirFiles.length).toBeGreaterThan(0);
    const reconciled = JSON.parse((await invokeCli(['list', '--json'])).stdout) as {
      tasks: Array<{ id: string; phase: string; summary?: string }>;
    };
    const doomedRow = reconciled.tasks.find((t) => t.id === doomedId);
    expect(doomedRow?.phase).toBe('failed');
    expect(doomedRow?.summary).toContain('exited unexpectedly');
  });

  // A `#!` script stands in for delta, which Windows cannot run as `delta.exe`; the PATH lookup
  // itself is covered for both platforms in cli-unit.test.ts.
  it.skipIf(process.platform === 'win32')('renders warden diff through delta on an interactive terminal and nowhere else', async () => {
    await writeFile(path.join(projectDir, 'README.md'), 'Baseline\n');
    const run = await invokeCli(['run', '--wait', '--config', configPath, 'Rename the greeting']);
    expect(run.code).toBe(0);

    const binDir = path.join(tempRoot, 'bin');
    await mkdir(binDir, { recursive: true });
    const fakeDelta = path.join(binDir, 'delta');
    const writeFake = async (body: string) => {
      await writeFile(fakeDelta, body);
      await chmod(fakeDelta, 0o755);
    };
    await writeFake(
      `#!${process.execPath}\nlet input = '';\nprocess.stdin.on('data', (c) => (input += c));\nprocess.stdin.on('end', () => process.stdout.write('FAKE DELTA ' + process.argv.slice(2).join(' ') + '\\nCWD ' + process.cwd() + '\\nPATH ' + process.env.PATH + '\\n' + input));\n`,
    );
    const terminal = { isTTY: true, env: { NO_COLOR: undefined, PATH: binDir } };

    // Interactive terminal with delta installed: delta receives the whole review, uncolored.
    const paged = await invokeCli(['diff'], terminal);
    expect(paged.code).toBe(0);
    expect(paged.stdout.split('\n')[0]).toBe('FAKE DELTA --navigate --line-numbers');
    // delta starts in the home directory, so the Git configuration it reads is the user's and
    // never the `.git/config` of the folder under review.
    expect(paged.stdout.split('\n')[1]).toBe(`CWD ${await realpath(homeDir)}`);
    expect(paged.stdout).toContain('Ready for Review · 2 files');
    expect(paged.stdout).toContain('\nM README.md +1 -1\nA notes/new.txt +1\n');
    expect(paged.stdout).toContain('diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md');
    expect(paged.stdout).toContain('diff --git a/notes/new.txt b/notes/new.txt\nnew file mode 100644\n--- /dev/null');
    expect(paged.stdout).not.toContain('\x1b[');
    expect(paged.stdout.match(/Ready for Review/g)).toHaveLength(1);

    // Piped output, --no-color, NO_COLOR and --json are for programs: no pager.
    for (const plain of [
      await invokeCli(['diff'], { isTTY: false, env: terminal.env }),
      await invokeCli(['diff', '--no-color'], terminal),
      await invokeCli(['diff'], { isTTY: true, env: { NO_COLOR: '1', PATH: binDir } }),
    ]) {
      expect(plain.code).toBe(0);
      expect(plain.stdout).not.toContain('FAKE DELTA');
      expect(plain.stdout).toContain('diff --git a/README.md b/README.md');
      expect(plain.stdout).not.toContain('\x1b[');
    }
    const json = await invokeCli(['diff', '--json'], terminal);
    expect(json.stdout).not.toContain('FAKE DELTA');
    expect((JSON.parse(json.stdout) as { candidates: unknown[] }).candidates).toHaveLength(1);

    // No delta on PATH: the terminal gets Warden's own colored diff.
    const without = await invokeCli(['diff'], { isTTY: true, env: { NO_COLOR: undefined, PATH: path.join(tempRoot, 'empty') } });
    expect(without.stdout).not.toContain('FAKE DELTA');
    expect(without.stdout).toContain('\x1b[32m+Proposed\x1b[0m');

    // A `delta` inside the user's folder is never run, although PATH names its directory the way
    // `npx` and `pnpm exec` do: the folder's node_modules/.bin, as an absolute entry.
    const projectBin = path.join(projectDir, 'node_modules', '.bin');
    await mkdir(projectBin, { recursive: true });
    await writeFile(path.join(projectBin, 'delta'), `#!${process.execPath}\nprocess.stdout.write('PLANTED\\n');\n`);
    await chmod(path.join(projectBin, 'delta'), 0o755);
    const planted = await invokeCli(['diff'], { isTTY: true, env: { NO_COLOR: undefined, PATH: projectBin } });
    expect(planted.stdout).not.toContain('PLANTED');
    expect(planted.stdout).toContain('\x1b[32m+Proposed\x1b[0m');
    // With the installed one behind it in PATH, that one renders the review.
    const behind = await invokeCli(['diff'], { isTTY: true, env: { NO_COLOR: undefined, PATH: [projectBin, binDir].join(':') } });
    expect(behind.stdout).not.toContain('PLANTED');
    expect(behind.stdout.split('\n')[0]).toBe('FAKE DELTA --navigate --line-numbers');
    // delta finds its own pager through PATH, so the folder's directory is gone from the one it gets.
    expect(behind.stdout.split('\n')[2]).toBe(`PATH ${binDir}`);
    await rm(path.join(projectDir, 'node_modules'), { recursive: true });

    // A status line alone is not paged.
    const taskId = (JSON.parse((await invokeCli(['list', '--json'])).stdout) as { tasks: Array<{ id: string }> }).tasks[0]!.id;
    const accepted = await invokeCli(['accept']);
    expect(accepted.code).toBe(0);
    const applied = await invokeCli(['diff', taskId.slice(0, 8)], terminal);
    expect(applied.code).toBe(0);
    expect(applied.stdout).not.toContain('FAKE DELTA');
    expect(applied.stdout).toContain('applied');
  });

  it.skipIf(process.platform === 'win32')('prints the review itself whenever delta does not end well', async () => {
    const binDir = path.join(tempRoot, 'bin');
    await mkdir(binDir, { recursive: true });
    const fakeDelta = path.join(binDir, 'delta');
    await writeFile(fakeDelta, `#!${process.execPath}\nprocess.stdout.write('FAKE DELTA\\n');\nprocess.stdin.pipe(process.stdout);\n`);
    await chmod(fakeDelta, 0o755);
    const terminal = { isTTY: true, env: { NO_COLOR: undefined, PATH: binDir } };

    // A task with nothing to review prints its status line, and a status line alone is not paged.
    const noSubmit = await invokeCli(['run', '--wait', '--config', configPath, 'Talk without submitting']);
    expect(noSubmit.code).toBe(1);
    const status = await invokeCli(['diff'], terminal);
    expect(status.code).toBe(0);
    expect(status.stdout).toMatch(/^Task [0-9a-f]{8}: /);
    expect(status.stdout).not.toContain('FAKE DELTA');
    const failedId = (JSON.parse((await invokeCli(['list', '--json'])).stdout) as { tasks: Array<{ id: string }> }).tasks[0]!.id;
    expect((await invokeCli(['delete', failedId.slice(0, 8)])).code).toBe(0);

    await writeFile(path.join(projectDir, 'README.md'), 'Baseline\n');
    const run = await invokeCli(['run', '--wait', '--config', configPath, 'Rename the greeting']);
    expect(run.code).toBe(0);
    const expectOwnReview = (stdout: string) => {
      expect(stdout.match(/Ready for Review/g)).toHaveLength(1);
      expect(stdout).toContain('diff --git a/README.md b/README.md');
      // Printed by Warden, so with Warden's colors, as on a terminal without delta.
      expect(stdout).toContain('\x1b[32m+Proposed\x1b[0m');
    };

    // Executable bit set, but not a program: the system hands it to a shell, which ends with 127
    // ("command not found"), the same code a binary for another platform produces.
    await writeFile(fakeDelta, 'not-a-program-on-this-machine\n');
    expectOwnReview((await invokeCli(['diff'], terminal)).stdout);

    // A file the system refuses to execute at all fails in the spawn itself.
    await writeFile(fakeDelta, '#!/nonexistent/interpreter\n');
    expectOwnReview((await invokeCli(['diff'], terminal)).stdout);

    // delta started and stopped with an error, as on an invalid option in the user's Git
    // configuration, or it is another program of that name: its message stays, the review follows.
    await writeFile(fakeDelta, `#!${process.execPath}\nprocess.stdout.write('Invalid color or style attribute\\n');\nprocess.exit(2);\n`);
    const failed = await invokeCli(['diff'], terminal);
    expect(failed.code).toBe(0);
    expect(failed.stdout.startsWith('Invalid color or style attribute\n')).toBe(true);
    expectOwnReview(failed.stdout);

    // The user quit the pager before it read everything: delta ends with success and nothing is printed again.
    await writeFile(fakeDelta, `#!${process.execPath}\nprocess.stdout.write('LEFT EARLY\\n');\nprocess.exit(0);\n`);
    const early = await invokeCli(['diff'], terminal);
    expect(early.code).toBe(0);
    expect(early.stdout).toBe('LEFT EARLY\n');
  });

  it('automatically triggers a stateless repair revision when target files changed on disk before warden accept', async () => {
    await writeFile(path.join(projectDir, 'README.md'), 'Baseline\n');

    const initial = await invokeCli(['run', '--wait', '--config', configPath, 'Rename the greeting']);
    expect(initial.code).toBe(0);

    // User modifies README.md externally while the persisted submission sits on disk.
    await writeFile(path.join(projectDir, 'README.md'), 'Modified while reviewing\n');

    const staleAccept = await invokeCli(['accept', '--wait', '--config', configPath]);
    expect(staleAccept.code).toBe(1);
    expect(staleAccept.stderr).toContain('Edit #1 cannot be applied');
    expect(staleAccept.stderr).toContain('Updated against current file');
    // User file was NOT overwritten during the failed accept!
    expect(await readFile(path.join(projectDir, 'README.md'), 'utf8')).toBe('Modified while reviewing\n');

    // Now the repaired submission matches current disk files and applies cleanly.
    const cleanAccept = await invokeCli(['accept']);
    expect(cleanAccept.code).toBe(0);
    expect(await readFile(path.join(projectDir, 'README.md'), 'utf8')).toBe('Proposed\n');
  });

  it('enforces branch isolation on accept and supports moving tasks across branches and deleting tasks', async () => {
    await mkdir(path.join(projectDir, '.git', 'refs', 'heads'), { recursive: true });
    await writeFile(path.join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/feature-a\n');
    await writeFile(path.join(projectDir, 'README.md'), 'Baseline\n');

    const created = await invokeCli(['run', '--wait', '--json', '--config', configPath, 'Rename the greeting']);
    expect(created.code).toBe(0);
    const { taskId } = JSON.parse(created.stdout) as { taskId: string };
    const prefix = taskId.slice(0, 8);

    await writeFile(path.join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const wrongBranchAccept = await invokeCli(['accept', prefix]);
    expect(wrongBranchAccept.code).toBe(1);
    expect(wrongBranchAccept.stderr).toContain('Check out feature-a');
    expect(await readFile(path.join(projectDir, 'README.md'), 'utf8')).toBe('Baseline\n');

    const moved = await invokeCli(['move-branch', prefix]);
    expect(moved.code).toBe(0);
    expect(moved.stdout).toContain('branch "main"');

    const deleted = await invokeCli(['delete', prefix]);
    expect(deleted.code).toBe(0);
    const afterDelete = JSON.parse((await invokeCli(['list', '--json'])).stdout) as { tasks: unknown[] };
    expect(afterDelete.tasks).toHaveLength(0);
  });

  it('reports turns that finish without calling submit and scans/implements TODO comments', async () => {
    const noSubmit = await invokeCli(['run', '--wait', '--config', configPath, 'Talk without submitting']);
    expect(noSubmit.code).toBe(1);
    expect(noSubmit.stderr).toContain('No submission:');
    expect(noSubmit.stderr).toContain('Please clarify which file to change.');

    await writeFile(path.join(projectDir, 'greet.js'), 'const ready = true;\n// TODO: greet by name\n');
    const todos = await invokeCli(['todos', '--json']);
    expect(todos.code).toBe(0);
    expect(JSON.parse(todos.stdout)).toEqual([{ path: 'greet.js', line: 2, marker: 'TODO', text: 'greet by name' }]);

    const implement = await invokeCli(['todo', '--wait', '--config', configPath, 'greet.js:2']);
    expect(implement.code).toBe(0);
    expect(await readFile(path.join(projectDir, 'greet.js'), 'utf8')).toBe('const ready = true;\n// TODO: greet by name\n');

    const accepted = await invokeCli(['accept']);
    expect(accepted.code).toBe(0);
    expect(await readFile(path.join(projectDir, 'greet.js'), 'utf8')).toBe('const ready = true;\nexport const greet = (name) => "Hello, " + name;\n');
  });

  it('runs tasks over the Anthropic Messages API channel in a single request and applies with zero follow-up requests', async () => {
    await writeFile(path.join(projectDir, 'app.ts'), 'export const port = 3000;\n');
    let requestCount = 0;
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        requestCount++;
        const event = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        event('message_start', {
          message: {
            id: `msg_${requestCount}`,
            type: 'message',
            role: 'assistant',
            model: 'claude-haiku-5-5',
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          },
        });
        const calls = [
          { name: 'add_edit', input: { path: 'app.ts', old_text: '3000', new_text: '8080' } },
          { name: 'submit', input: { summary: 'Switch port to 8080' } },
        ];
        calls.forEach((call, index) => {
          event('content_block_start', {
            index,
            content_block: { type: 'tool_use', id: `toolu_${index}`, name: call.name, input: {} },
          });
          event('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.input) } });
          event('content_block_stop', { index });
        });
        event('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 1 } });
        event('message_stop', {});
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const { port } = server.address() as AddressInfo;
      const run = await invokeCli(['run', '--wait', '--channel', 'anthropic', '-m', 'claude-haiku-5-5', 'Use port 8080'], {
        client: () => new Anthropic({ apiKey: 'scripted', baseURL: `http://127.0.0.1:${port}` }),
      });
      expect(run.code).toBe(0);
      expect(run.stdout).toContain('Switch port to 8080');
      expect(requestCount).toBe(1);
      expect(await readFile(path.join(projectDir, 'app.ts'), 'utf8')).toBe('export const port = 3000;\n');

      // Server is closed BEFORE warden accept — proving accept needs zero LLM API calls!
      await new Promise<void>((resolve) => server.close(() => resolve()));
      const applyRes = await invokeCli(['accept']);
      expect(applyRes.code).toBe(0);
      expect(requestCount).toBe(1);
      expect(await readFile(path.join(projectDir, 'app.ts'), 'utf8')).toBe('export const port = 8080;\n');
    } finally {
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('runs multiple parallel candidates with --multi, revises/rejects individual candidates, and cleans up siblings on accept', async () => {
    await writeFile(path.join(projectDir, 'README.md'), 'Baseline\n');

    const unconfigured = await invokeCli(['run', '--multi', '--config', configPath, 'Multi-run greeting']);
    expect(unconfigured.code).toBe(1);
    expect(unconfigured.stderr).toContain('No Multi-Run agents are configured');

    const multiConfigPath = path.join(tempRoot, 'multi-config.json');
    await writeFile(
      multiConfigPath,
      JSON.stringify({
        agent: 'acp',
        acpAgents: {
          fixture: {
            label: 'Fixture ACP',
            command: process.execPath,
            args: [fixtureAgent, journalPath, 'workbench'],
          },
        },
        multiRunAgents: [
          { agent: 'fixture', label: 'Minimal', prompt: 'VARIANT_MINIMAL' },
          { agent: 'fixture', label: 'Thorough', prompt: 'VARIANT_THOROUGH' },
        ],
      }),
    );

    const multiRun = await invokeCli(['run', '--multi', '--wait', '--json', '--config', multiConfigPath, 'Multi-run greeting']);
    expect(multiRun.code).toBe(0);
    const { taskId } = JSON.parse(multiRun.stdout) as { taskId: string };
    const prefix = taskId.slice(0, 8);

    // Accepting without --run fails unambiguously when multiple candidates are ready.
    const ambiguous = await invokeCli(['accept', prefix]);
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.stderr).toContain('Multiple candidates are ready for review');

    const commentMin = await invokeCli(['comment', '--wait', '--config', multiConfigPath, '--run', 'Minimal', prefix, 'Add exclamation']);
    expect(commentMin.code).toBe(0);
    expect(commentMin.stdout).toContain('Revised minimal greeting');

    const diffThorough = await invokeCli(['diff', prefix, '--run', 'Thorough']);
    expect(diffThorough.code).toBe(0);
    expect(diffThorough.stdout).toContain('+Thorough Greeting');

    // Both candidates in one review: what each proposes comes first, every diff after. A diff
    // renderer draws a line that follows a hunk and starts with a space, `+` or `-` as part of that
    // hunk, so between the diffs a candidate is announced by its bracketed label and nothing else.
    const both = await invokeCli(['diff', prefix]);
    expect(both.code).toBe(0);
    const bothLines = both.stdout.split('\n');
    const firstDiff = bothLines.findIndex((line) => line.startsWith('diff --git '));
    expect(bothLines.slice(0, firstDiff - 1)).toEqual([
      expect.stringMatching(/^Task [0-9a-f]{8}: /),
      '',
      '[run-1: Minimal (Fixture ACP)]',
      'Ready for Review · 1 file',
      'Revised minimal greeting',
      '',
      '[run-2: Thorough (Fixture ACP)]',
      'Ready for Review · 2 files',
      'Thorough greeting with note',
      '',
      'M README.md +1 -1',
      'A notes/multi.txt +1',
      '',
    ]);
    expect(bothLines[firstDiff - 1]).toBe('[run-1: Minimal (Fixture ACP)]');
    const diffLine = /^(diff --git |new file mode |--- |\+\+\+ |@@ |[ +-]|\\ |$)/;
    expect(bothLines.slice(firstDiff).filter((line) => !diffLine.test(line))).toEqual(['[run-2: Thorough (Fixture ACP)]']);
    expect(both.stdout.match(/^diff --git /gm)).toHaveLength(3);
    expect(both.stdout).toContain('+Minimal Greeting!');
    expect(both.stdout).toContain('+Thorough extra note');

    const accepted = await invokeCli(['accept', prefix, '--run', 'Minimal']);
    expect(accepted.code).toBe(0);
    expect(await readFile(path.join(projectDir, 'README.md'), 'utf8')).toBe('Minimal Greeting!\n');
    await expect(readFile(path.join(projectDir, 'notes', 'multi.txt'), 'utf8')).rejects.toThrow();
  });

  it('creates, revises, inspects, executes steps from, and clears branch-scoped plans via warden plan', async () => {
    await mkdir(path.join(projectDir, '.git', 'refs', 'heads'), { recursive: true });
    await writeFile(path.join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(path.join(projectDir, 'README.md'), 'Baseline\n');

    const empty = await invokeCli(['plan']);
    expect(empty.code).toBe(0);
    expect(empty.stdout).toContain('No plan saved for');
    expect(empty.stdout).toContain('(branch: main)');

    const drafted = await invokeCli(['plan', '--wait', '--json', '--config', configPath, 'Plan release rollout']);
    expect(drafted.code).toBe(0);
    const planTaskId = (JSON.parse(drafted.stdout) as { taskId: string }).taskId;

    const revisedPlan = await invokeCli(['comment', '--wait', '--config', configPath, planTaskId.slice(0, 8), 'Add third step']);
    expect(revisedPlan.code).toBe(0);
    expect(revisedPlan.stdout).toContain('diff --git a/warden:plan.md b/warden:plan.md\nnew file mode 100644');
    expect(revisedPlan.stdout).toContain('+# Release Plan');
    expect(revisedPlan.stdout).toContain('+- [ ] Verify release notes');

    const appliedPlan = await invokeCli(['accept', planTaskId.slice(0, 8)]);
    expect(appliedPlan.code).toBe(0);
    expect(appliedPlan.stdout).toContain('Applied (1 file written).');

    await expect(readFile(path.join(projectDir, 'plan.md'), 'utf8')).rejects.toThrow();

    const inspected = JSON.parse((await invokeCli(['plan', '--json'])).stdout) as {
      branch: string;
      exists: boolean;
      filePath: string;
      parsed: { title: string; totalSteps: number; completedSteps: number };
    };
    expect(inspected.branch).toBe('main');
    expect(inspected.exists).toBe(true);
    expect(inspected.filePath.startsWith(dataDir)).toBe(true);
    expect(inspected.parsed).toMatchObject({ title: 'Release Plan', totalSteps: 3, completedSteps: 0 });

    const outOfBounds = await invokeCli(['plan', '--config', configPath, '--step', '9']);
    expect(outOfBounds.code).toBe(1);
    expect(outOfBounds.stderr).toContain('Plan has 3 steps; step #9 does not exist.');

    const stepRun = await invokeCli(['plan', '--wait', '--config', configPath, '--step', '1']);
    expect(stepRun.code).toBe(0);
    expect(stepRun.stdout).toContain('Ready for Review · 2 files');
    expect(stepRun.stdout).toContain('-- [ ] Update greeting header');
    expect(stepRun.stdout).toContain('+- [x] Update greeting header');

    expect((await invokeCli(['accept'])).code).toBe(0);
    expect(await readFile(path.join(projectDir, 'notes', 'planned-step.txt'), 'utf8')).toBe('Completed: Update greeting header\n');

    const afterStep = JSON.parse((await invokeCli(['plan', '--json'])).stdout) as {
      parsed: { totalSteps: number; completedSteps: number };
    };
    expect(afterStep.parsed).toMatchObject({ totalSteps: 3, completedSteps: 1 });

    await writeFile(path.join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/feat-other\n');
    const otherBranch = JSON.parse((await invokeCli(['plan', '--json'])).stdout) as { exists: boolean };
    expect(otherBranch.exists).toBe(false);

    await writeFile(path.join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const cleared = await invokeCli(['plan', '--clear']);
    expect(cleared.code).toBe(0);
    expect(cleared.stdout).toContain('Cleared Plan (main).');
    expect((JSON.parse((await invokeCli(['plan', '--json'])).stdout) as { exists: boolean }).exists).toBe(false);
  });

  it('queues detached CLI comments with --wait draining, preserves waiting submissions on invalid stale-accept config, and supports --json on delete/move-branch', async () => {
    await mkdir(path.join(projectDir, '.git'), { recursive: true });
    await writeFile(path.join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(path.join(projectDir, 'README.md'), 'Baseline\n');

    const detachedEntry = ['--import', tsxImportUrl, cliEntryTs];
    const started = await invokeCli(['run', '--json', '--config', configPath, 'Rename the greeting'], { entryArgs: detachedEntry });
    expect(started.code).toBe(0);
    const { taskId } = JSON.parse(started.stdout) as { taskId: string };

    await vi.waitFor(
      async () => {
        const listed = JSON.parse((await invokeCli(['list', '--json'])).stdout) as { tasks: Array<{ id: string; phase: string }> };
        expect(listed.tasks.find((t) => t.id === taskId)?.phase).toBe('review');
      },
      { timeout: 10_000 },
    );

    // Start a gated background revision via detached worker, then run `warden comment --wait` while it is running.
    const gatedStart = await invokeCli(['comment', '--json', '--config', configPath, taskId.slice(0, 8), 'WAIT_FOR_GATE: inspect greeting'], {
      entryArgs: detachedEntry,
    });
    expect(gatedStart.code).toBe(0);
    expect(JSON.parse(gatedStart.stdout)).toMatchObject({ status: 'running', taskId });

    await vi.waitFor(
      async () => {
        await readFile(`${journalPath}.working`, 'utf8');
      },
      { timeout: 10_000 },
    );

    // Release the gate shortly after `warden comment --wait` queues its comment on the running detached worker.
    setTimeout(() => {
      void writeFile(`${journalPath}.release`, 'go');
    }, 150);

    const waitedComment = await invokeCli(
      ['comment', '--wait', '--json', '--config', configPath, '--file', 'notes/new.txt', '--line', '1', taskId.slice(0, 8), 'Revise note'],
      { entryArgs: detachedEntry },
    );
    expect(waitedComment.code).toBe(0);
    expect(JSON.parse(waitedComment.stdout)).toMatchObject({
      status: 'review',
      taskId,
      summary: 'Revised note from queued comment',
    });

    // Make README.md stale on disk and call `warden accept` with a broken --config: the Ready for Review submission must remain intact!
    await writeFile(path.join(projectDir, 'README.md'), 'Changed on disk\n');
    const badConfigAccept = await invokeCli(['accept', '--config', path.join(tempRoot, 'missing-config.json'), taskId.slice(0, 8)], {
      entryArgs: detachedEntry,
    });
    expect(badConfigAccept.code).toBe(1);
    const stillReview = JSON.parse((await invokeCli(['list', '--json'])).stdout) as { tasks: Array<{ id: string; phase: string }> };
    expect(stillReview.tasks.find((t) => t.id === taskId)?.phase).toBe('review');

    // Structured --json output on move-branch and delete.
    await writeFile(path.join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/feat-json\n');
    const movedJson = await invokeCli(['move-branch', '--json', '--config', configPath, taskId.slice(0, 8)]);
    expect(movedJson.code).toBe(0);
    expect(JSON.parse(movedJson.stdout)).toMatchObject({ moved: true, taskId, branch: 'feat-json' });

    const deletedJson = await invokeCli(['delete', '--json', taskId.slice(0, 8)]);
    expect(deletedJson.code).toBe(0);
    expect(JSON.parse(deletedJson.stdout)).toMatchObject({ deleted: true, taskId });
  });
});
