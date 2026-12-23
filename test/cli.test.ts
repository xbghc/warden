import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../packages/cli/src/index.js';

const fixtureAgent = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));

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
  if (originalXdgData === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = originalXdgData;
  await rm(tempRoot, { recursive: true, force: true });
});

async function invokeCli(
  argv: string[],
  options: {
    stdinLines?: string[];
    onStdout?: (chunk: string, stdin: PassThrough, fullStdout: string) => void | Promise<void>;
    client?: () => Anthropic;
  } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdin = new PassThrough();
  const stdoutStream = new PassThrough();
  const stderrStream = new PassThrough();
  let stdout = '';
  let stderr = '';

  stdoutStream.setEncoding('utf8');
  stderrStream.setEncoding('utf8');
  stdoutStream.on('data', (chunk: string) => {
    stdout += chunk;
    void options.onStdout?.(chunk, stdin, stdout);
  });
  stderrStream.on('data', (chunk: string) => {
    stderr += chunk;
  });

  if (options.stdinLines) {
    for (const line of options.stdinLines) stdin.write(`${line}\n`);
    stdin.end();
  } else if (!options.onStdout) {
    stdin.end();
  }

  const code = await runCli(argv, {
    stdin,
    stdout: stdoutStream,
    stderr: stderrStream,
    isTTY: false,
    cwd: projectDir,
    homeDir,
    env: { ...process.env, XDG_DATA_HOME: dataDir, NO_COLOR: '1' },
    ...(options.client ? { client: options.client } : {}),
  });
  return { code, stdout, stderr };
}

describe('Warden CLI integration', () => {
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

  it('supports revision comments followed by atomic acceptance, and direct rejection discarding the task', async () => {
    await writeFile(path.join(projectDir, 'README.md'), 'Baseline\n');

    const rejectedRun = await invokeCli(['run', '--config', configPath, 'Rename the greeting'], {
      stdinLines: ['r'],
    });
    expect(rejectedRun.code).toBe(1);
    expect(rejectedRun.stderr).toContain('Rejected. Task discarded; nothing was written to your files.');
    expect(await readFile(path.join(projectDir, 'README.md'), 'utf8')).toBe('Baseline\n');
    expect((JSON.parse((await invokeCli(['list', '--json'])).stdout) as { tasks: unknown[] }).tasks).toHaveLength(0);

    const run = await invokeCli(['run', '--config', configPath, 'Rename the greeting'], {
      stdinLines: ['Revise note', 'y'],
    });
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('Ready for Review · 2 files');
    expect(run.stdout).toContain('Change the greeting');
    expect(run.stdout).toContain('-Baseline');
    expect(run.stdout).toContain('+Proposed');
    expect(run.stdout).toContain('Revised note from queued comment');
    expect(run.stdout).toContain('+Revised note');
    expect(run.stdout).toContain('Applied (2 files written).');

    expect(await readFile(path.join(projectDir, 'README.md'), 'utf8')).toBe('Proposed\n');
    expect(await readFile(path.join(projectDir, 'notes', 'new.txt'), 'utf8')).toBe('Revised note\n');

    const listed = await invokeCli(['list', '--json']);
    expect(listed.code).toBe(0);
    const parsed = JSON.parse(listed.stdout) as { tasks: Array<{ id: string; title: string; status: string }> };
    expect(parsed.tasks).toHaveLength(1);
    expect(parsed.tasks[0]?.status).toBe('applied');
    expect(parsed.tasks[0]?.title).toBe('Rename the greeting');
  });

  it('recovers when the user changes a target file while a submission is waiting for review', async () => {
    await writeFile(path.join(projectDir, 'README.md'), 'Baseline\n');
    let promptsSeen = 0;

    const run = await invokeCli(['run', '--config', configPath, 'Rename the greeting'], {
      onStdout: async (chunk, stdin) => {
        if (!chunk.includes('Accept [y], reject [r], stop [q], or type a comment to revise:')) return;
        promptsSeen++;
        if (promptsSeen === 1) {
          // Simulate an external edit while the first submission is waiting.
          await writeFile(path.join(projectDir, 'README.md'), 'Modified while reviewing\n');
          stdin.write('y\n');
        } else if (promptsSeen === 2) {
          stdin.write('y\n');
          stdin.end();
        }
      },
    });

    expect(run.code).toBe(0);
    expect(promptsSeen).toBe(2);
    expect(run.stdout).toContain('Updated against current file');
    expect(await readFile(path.join(projectDir, 'README.md'), 'utf8')).toBe('Proposed\n');
  });

  it('automatically asks the agent to re-propose when a target file conflicts on disk while waiting at the review prompt', async () => {
    await writeFile(path.join(projectDir, 'README.md'), 'Baseline\n');
    let promptsSeen = 0;

    const run = await invokeCli(['run', '--config', configPath, 'Rename the greeting'], {
      onStdout: async (chunk, stdin) => {
        if (!chunk.includes('Accept [y], reject [r], stop [q], or type a comment to revise:')) return;
        promptsSeen++;
        if (promptsSeen === 1) {
          // Do not send 'y'; saving a conflicting change on disk must auto-trigger re-proposal.
          await writeFile(path.join(projectDir, 'README.md'), 'Conflicting external save\n');
        } else if (promptsSeen === 2) {
          stdin.write('y\n');
          stdin.end();
        }
      },
    });

    expect(run.code).toBe(0);
    expect(promptsSeen).toBe(2);
    expect(run.stderr).toContain('Target files changed on disk');
    expect(run.stdout).toContain('Updated against current file');
    expect(await readFile(path.join(projectDir, 'README.md'), 'utf8')).toBe('Proposed\n');
  });

  it('stops cleanly on q without writing files and supports deleting and moving tasks across branches', async () => {
    await mkdir(path.join(projectDir, '.git', 'refs', 'heads'), { recursive: true });
    await writeFile(path.join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/feature-a\n');
    await writeFile(path.join(projectDir, 'README.md'), 'Baseline\n');

    const stopped = await invokeCli(['run', '--config', configPath, 'Rename the greeting'], {
      stdinLines: ['q'],
    });
    expect(stopped.code).toBe(1);
    expect(stopped.stderr).toContain('Stopped. Nothing was written to your files.');
    expect(await readFile(path.join(projectDir, 'README.md'), 'utf8')).toBe('Baseline\n');

    const beforeMove = JSON.parse((await invokeCli(['list', '--json'])).stdout) as {
      branch: string | null;
      tasks: Array<{ id: string; branch: string | null; status: string }>;
    };
    expect(beforeMove.branch).toBe('feature-a');
    expect(beforeMove.tasks[0]?.branch).toBe('feature-a');
    expect(beforeMove.tasks[0]?.status).toBe('open');
    const prefix = beforeMove.tasks[0]!.id.slice(0, 8);

    await writeFile(path.join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const moved = await invokeCli(['move-branch', prefix]);
    expect(moved.code).toBe(0);
    expect(moved.stdout).toContain('branch "main"');

    const deleted = await invokeCli(['delete', prefix]);
    expect(deleted.code).toBe(0);
    const afterDelete = JSON.parse((await invokeCli(['list', '--json'])).stdout) as { tasks: unknown[] };
    expect(afterDelete.tasks).toHaveLength(0);
  });

  it('reports turns that finish without calling submit and scans/implements TODO comments', async () => {
    const noSubmit = await invokeCli(['run', '--config', configPath, 'Talk without submitting']);
    expect(noSubmit.code).toBe(1);
    expect(noSubmit.stderr).toContain('No submission: the agent finished without calling submit.');
    expect(noSubmit.stderr).toContain('Please clarify which file to change.');

    await writeFile(path.join(projectDir, 'greet.js'), 'const ready = true;\n// TODO: greet by name\n');
    const todos = await invokeCli(['todos', '--json']);
    expect(todos.code).toBe(0);
    expect(JSON.parse(todos.stdout)).toEqual([{ path: 'greet.js', line: 2, marker: 'TODO', text: 'greet by name' }]);

    const implement = await invokeCli(['todo', '--config', configPath, 'greet.js:2'], {
      stdinLines: ['y'],
    });
    expect(implement.code).toBe(0);
    expect(await readFile(path.join(projectDir, 'greet.js'), 'utf8')).toBe('const ready = true;\nexport const greet = (name) => "Hello, " + name;\n');
  });

  it('runs tasks over the Anthropic Messages API channel against a local SSE server', async () => {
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
        if (requestCount === 1) {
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
        } else {
          event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
          event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Done.' } });
          event('content_block_stop', { index: 0 });
          event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } });
        }
        event('message_stop', {});
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const { port } = server.address() as AddressInfo;
      const run = await invokeCli(['run', '--channel', 'anthropic', '-m', 'claude-haiku-5-5', 'Use port 8080'], {
        stdinLines: ['y'],
        client: () => new Anthropic({ apiKey: 'scripted', baseURL: `http://127.0.0.1:${port}` }),
      });
      expect(run.code).toBe(0);
      expect(run.stdout).toContain('Switch port to 8080');
      expect(await readFile(path.join(projectDir, 'app.ts'), 'utf8')).toBe('export const port = 8080;\n');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('runs multiple parallel candidates with --multi, supports deferring/rejecting a candidate, and stops siblings on accept', async () => {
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

    let sawThorough = false;
    let rejectedMinimal = false;
    let answeredPromptLen = 0;

    const multiRun = await invokeCli(['run', '--multi', '--config', multiConfigPath, 'Multi-run greeting'], {
      onStdout: (_chunk, stdin, fullStdout) => {
        const tail = fullStdout.slice(answeredPromptLen);
        const match = /Accept (Minimal|Thorough) \[y\], reject \1 \[r\],.*type a comment for \1: $/.exec(tail);
        if (!match) return;
        answeredPromptLen = fullStdout.length;
        const candidate = match[1]!;
        if (candidate === 'Thorough') {
          sawThorough = true;
          // Defer Thorough so we end up accepting the revised Minimal candidate.
          stdin.write('s\n');
        } else if (!rejectedMinimal) {
          rejectedMinimal = true;
          stdin.write('Add exclamation\n');
        } else if (!sawThorough) {
          // Ensure we also inspect Thorough at least once before accepting Minimal.
          stdin.write('s\n');
        } else {
          stdin.write('y\n');
          stdin.end();
        }
      },
    });

    expect(multiRun.code).toBe(0);
    expect(sawThorough).toBe(true);
    expect(rejectedMinimal).toBe(true);
    expect(multiRun.stdout).toContain('2× Multi-Run: Minimal [acp:fixture], Thorough [acp:fixture]');
    expect(multiRun.stdout).toContain('Accepted Minimal — applied (1 file written).');
    expect(await readFile(path.join(projectDir, 'README.md'), 'utf8')).toBe('Minimal Greeting!\n');
    await expect(readFile(path.join(projectDir, 'notes', 'multi.txt'), 'utf8')).rejects.toThrow();

    const listed = JSON.parse((await invokeCli(['list', '--json'])).stdout) as {
      tasks: Array<{ id: string; title: string; status: string }>;
    };
    expect(listed.tasks).toHaveLength(1);
    expect(listed.tasks[0]?.title).toBe('Multi-run greeting');
    expect(listed.tasks[0]?.status).toBe('applied');
  });

  it('creates, inspects, executes steps from, and clears branch-scoped plans via warden plan without polluting workspace files', async () => {
    await mkdir(path.join(projectDir, '.git', 'refs', 'heads'), { recursive: true });
    await writeFile(path.join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(path.join(projectDir, 'README.md'), 'Baseline\n');

    const empty = await invokeCli(['plan']);
    expect(empty.code).toBe(0);
    expect(empty.stdout).toContain('No plan saved for');
    expect(empty.stdout).toContain('(branch: main)');

    const drafted = await invokeCli(['plan', '--config', configPath, 'Plan release rollout'], {
      stdinLines: ['Add third step', 'y'],
    });
    expect(drafted.code).toBe(0);
    expect(drafted.stdout).toContain('diff --warden a/Plan (main) b/Plan (main) (new file)');
    expect(drafted.stdout).toContain('+# Release Plan');
    expect(drafted.stdout).toContain('+- [ ] Verify release notes');
    expect(drafted.stdout).toContain('Applied (1 file written).');

    // Workspace contains no plan.md file.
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

    const stepRun = await invokeCli(['plan', '--config', configPath, '--step', '1'], {
      stdinLines: ['y'],
    });
    expect(stepRun.code).toBe(0);
    expect(stepRun.stdout).toContain('Ready for Review · 2 files');
    expect(stepRun.stdout).toContain('-- [ ] Update greeting header');
    expect(stepRun.stdout).toContain('+- [x] Update greeting header');
    expect(await readFile(path.join(projectDir, 'notes', 'planned-step.txt'), 'utf8')).toBe('Completed: Update greeting header\n');

    const afterStep = JSON.parse((await invokeCli(['plan', '--json'])).stdout) as {
      parsed: { totalSteps: number; completedSteps: number };
    };
    expect(afterStep.parsed).toMatchObject({ totalSteps: 3, completedSteps: 1 });

    // Switching branches isolates plans cleanly.
    await writeFile(path.join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/feat-other\n');
    const otherBranch = JSON.parse((await invokeCli(['plan', '--json'])).stdout) as { exists: boolean };
    expect(otherBranch.exists).toBe(false);

    await writeFile(path.join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const cleared = await invokeCli(['plan', '--clear']);
    expect(cleared.code).toBe(0);
    expect(cleared.stdout).toContain('Cleared Plan (main).');
    expect((JSON.parse((await invokeCli(['plan', '--json'])).stdout) as { exists: boolean }).exists).toBe(false);
  });
});
