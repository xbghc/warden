import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli, type RpcWorkbenchSnapshot } from '../packages/cli/src/index.js';

const fixtureAgent = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));

let tempRoot: string;
let projectDir: string;
let homeDir: string;
let dataDir: string;
let configPath: string;
let journalPath: string;

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'warden-rpc-test-'));
  projectDir = path.join(tempRoot, 'project');
  homeDir = path.join(tempRoot, 'home');
  dataDir = path.join(tempRoot, 'xdg-data');
  configPath = path.join(tempRoot, 'config.json');
  journalPath = path.join(tempRoot, 'acp-journal.jsonl');
  await mkdir(projectDir, { recursive: true });
  await mkdir(homeDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });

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
      multiRunAgents: [
        { agent: 'fixture', label: 'Minimal', prompt: 'VARIANT_MINIMAL' },
        { agent: 'fixture', label: 'Thorough', prompt: 'VARIANT_THOROUGH' },
        { agent: 'fixture', label: 'Explorer', prompt: 'VARIANT_HOLD' },
      ],
    }),
  );
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function startRpcSession() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdout.setEncoding('utf8');
  stderr.setEncoding('utf8');

  let nextId = 0;
  const pending = new Map<number, { resolve: (val: unknown) => void; reject: (err: Error) => void }>();
  const notifications: RpcWorkbenchSnapshot[] = [];
  const rl = readline.createInterface({ input: stdout, terminal: false });

  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line) as {
      id?: number | null;
      result?: unknown;
      error?: { code: number; message: string };
      method?: string;
      params?: RpcWorkbenchSnapshot;
    };
    if (typeof msg.id === 'number') {
      const waiter = pending.get(msg.id);
      pending.delete(msg.id);
      if (waiter) {
        if (msg.error) waiter.reject(new Error(msg.error.message));
        else waiter.resolve(msg.result);
      }
    } else if (msg.method === 'stateChanged' && msg.params) {
      notifications.push(msg.params);
    }
  });

  const exited = runCli(['rpc', '--cwd', projectDir, '--config', configPath], {
    stdin,
    stdout,
    stderr,
    isTTY: false,
    cwd: projectDir,
    homeDir,
    env: { ...process.env, XDG_DATA_HOME: dataDir },
  });

  const call = <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
    const id = ++nextId;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (val: unknown) => void, reject });
      stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  };

  const waitForState = async (predicate: (state: RpcWorkbenchSnapshot) => boolean, timeoutMs = 15_000): Promise<RpcWorkbenchSnapshot> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const polled = await call<RpcWorkbenchSnapshot>('getState');
      if (predicate(polled)) return polled;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('Timed out waiting for RPC state condition.');
  };

  const close = async () => {
    try {
      await call('shutdown');
    } catch {
      stdin.end();
    }
    rl.close();
    await exited;
  };

  return { stdin, call, waitForState, close };
}

describe('Warden stdio JSON-RPC server (warden rpc)', () => {
  it('drives single-run tasks, inline diff comments, stale-edit recovery and branch checks over JSON-RPC', async () => {
    await mkdir(path.join(projectDir, '.git', 'refs', 'heads'), { recursive: true });
    await writeFile(path.join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(path.join(projectDir, 'README.md'), 'Baseline\n');

    const rpc = startRpcSession();
    try {
      const init = await rpc.call<RpcWorkbenchSnapshot>('initialize');
      expect(init.branch).toBe('main');
      expect(init.multiRunCount).toBe(3);
      expect(init.multiRunEnabled).toBe(false);

      const created = await rpc.call<{ taskId: string }>('createTask', { prompt: 'Rename the greeting' });
      const reviewState = await rpc.waitForState((s) => s.tasks.some((t) => t.id === created.taskId && t.status === 'review'));
      const card = reviewState.tasks.find((t) => t.id === created.taskId)!;
      expect(card.files).toHaveLength(2);
      expect(card.files[0]?.unifiedDiff).toContain('+Proposed');

      // Immediate inline comment triggers gated agent work, allowing queued comment + cancellation test.
      const sent = await rpc.call<{ status: string }>('submitComment', {
        taskId: created.taskId,
        path: 'README.md',
        startLine: 1,
        endLine: 1,
        side: 'proposed',
        body: 'WAIT_FOR_GATE: inspect greeting',
      });
      expect(sent.status).toBe('sent');

      await rpc.waitForState((s) => s.tasks.some((t) => t.id === created.taskId && t.status === 'running'));
      const workDeadline = Date.now() + 10_000;
      while (!existsSync(`${journalPath}.working`) && Date.now() < workDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const q1 = await rpc.call<{ status: string; commentId: string }>('submitComment', {
        taskId: created.taskId,
        path: 'notes/new.txt',
        startLine: 1,
        endLine: 1,
        side: 'proposed',
        body: 'Revise note from RPC',
      });
      const q2 = await rpc.call<{ status: string; commentId: string }>('submitComment', {
        taskId: created.taskId,
        path: 'README.md',
        startLine: 1,
        endLine: 1,
        side: 'current',
        body: 'Cancelled RPC comment',
      });
      expect(q1.status).toBe('queued');
      expect(q2.status).toBe('queued');

      const removed = await rpc.call<{ removed: boolean }>('deleteQueuedComment', {
        taskId: created.taskId,
        commentId: q2.commentId,
      });
      expect(removed.removed).toBe(true);

      await writeFile(`${journalPath}.release`, 'go');
      const revised = await rpc.waitForState((s) => s.tasks.some((t) => t.id === created.taskId && t.status === 'review'));
      expect(revised.tasks[0]?.files.find((f) => f.path === 'notes/new.txt')?.proposed).toBe('Revised note\n');

      // Automatic conflict re-proposal when a target file on disk conflicts while waiting in Ready for Review (without calling acceptEdits).
      await writeFile(path.join(projectDir, 'README.md'), 'Edited externally\n');
      await rpc.waitForState((s) => {
        const t = s.tasks.find((row) => row.id === created.taskId);
        return Boolean(t && t.status === 'review' && t.summary === 'Updated against current file');
      });

      // Branch mismatch blocks acceptEdits AND ignores external disk edits made on another branch.
      await writeFile(path.join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/feat-nvim\n');
      await rpc.waitForState((s) => s.branch === 'feat-nvim');
      await writeFile(path.join(projectDir, 'README.md'), 'Other branch edit\n');
      await new Promise((r) => setTimeout(r, 150));
      const whileOnOtherBranch = await rpc.call<RpcWorkbenchSnapshot>('getState');
      expect(whileOnOtherBranch.tasks.find((row) => row.id === created.taskId)?.summary).toBe('Updated against current file');
      await expect(rpc.call('acceptEdits', { taskId: created.taskId })).rejects.toThrow(/Check out main/);

      // Moving the task onto feat-nvim where README.md is now 'Other branch edit\n' automatically triggers conflict re-proposal!
      await rpc.call('moveTaskToBranch', { taskId: created.taskId });
      await rpc.waitForState((s) => {
        const t = s.tasks.find((row) => row.id === created.taskId);
        const readmePreview = t?.files.find((f) => f.path === 'README.md');
        return Boolean(t && t.status === 'review' && readmePreview?.original === 'Other branch edit\n' && readmePreview?.proposed === 'Proposed\n');
      });

      const appliedOutcome = await rpc.call<{ applied: boolean; files: string[] }>('acceptEdits', {
        taskId: created.taskId,
      });
      expect(appliedOutcome.applied).toBe(true);
      expect(await readFile(path.join(projectDir, 'README.md'), 'utf8')).toBe('Proposed\n');
      expect(await readFile(path.join(projectDir, 'notes', 'new.txt'), 'utf8')).toBe('Revised note\n');

      // Non-conflicting disk edit refreshes diff preview in place without re-running agent; conflicting disk edit auto-reproposes.
      await writeFile(path.join(projectDir, 'README.md'), 'Header: v1\nBody: keep\nFooter: v1\n');
      const footerTask = await rpc.call<{ taskId: string }>('createTask', { prompt: 'Edit footer line' });
      await rpc.waitForState((s) => s.tasks.some((t) => t.id === footerTask.taskId && t.status === 'review'));

      await writeFile(path.join(projectDir, 'README.md'), 'Header: v2\nBody: keep\nFooter: v1\n');
      const nonConflicting = await rpc.waitForState((s) => {
        const t = s.tasks.find((row) => row.id === footerTask.taskId);
        return Boolean(t && t.status === 'review' && t.files[0]?.proposed === 'Header: v2\nBody: keep\nFooter: v2\n');
      });
      expect(nonConflicting.tasks.find((row) => row.id === footerTask.taskId)?.summary).toBe('Update footer line');

      await writeFile(path.join(projectDir, 'README.md'), 'Header: v2\nBody: keep\nFooter: conflict\n');
      await rpc.waitForState((s) => {
        const t = s.tasks.find((row) => row.id === footerTask.taskId);
        return Boolean(t && t.status === 'review' && t.summary === 'Repaired footer line' && t.files[0]?.proposed === 'Header: v2\nBody: keep\nFooter: v2\n');
      });
      await rpc.call('rejectEdits', { taskId: footerTask.taskId });
    } finally {
      await rpc.close();
    }
  });

  it('orchestrates parallel Multi-Run candidates, targeted rejection/stop, and sibling cleanup over JSON-RPC', async () => {
    await writeFile(path.join(projectDir, 'README.md'), 'Baseline\n');
    const rpc = startRpcSession();
    try {
      await rpc.call('initialize');
      const toggled = await rpc.call<{ multiRunEnabled: boolean; multiRunCount: number }>('toggleMultiRun');
      expect(toggled).toEqual({ multiRunEnabled: true, multiRunCount: 3 });

      const created = await rpc.call<{ taskId: string; multi: boolean }>('createTask', { prompt: 'Multi-run greeting' });
      expect(created.multi).toBe(true);

      const state = await rpc.waitForState((s) => {
        const t = s.tasks.find((row) => row.id === created.taskId);
        return Boolean(
          t &&
            t.candidates.length === 3 &&
            t.candidates[0]?.status === 'review' &&
            t.candidates[1]?.status === 'review' &&
            t.candidates[2]?.status === 'running',
        );
      });
      const multiCard = state.tasks.find((row) => row.id === created.taskId)!;
      expect(multiCard.statusLabel).toBe('Ready for Review · 2/3');

      // Inline diff comment revises Candidate #1 while Candidate #2 stays Ready for Review.
      const commentSent = await rpc.call<{ status: string }>('submitComment', {
        taskId: created.taskId,
        runId: 'run-1',
        path: 'README.md',
        startLine: 1,
        endLine: 1,
        side: 'proposed',
        body: 'Add exclamation',
      });
      expect(commentSent.status).toBe('sent');
      await rpc.waitForState((s) => {
        const t = s.tasks.find((row) => row.id === created.taskId);
        return t?.candidates[0]?.summary === 'Revised minimal greeting' && t.candidates[1]?.status === 'review';
      });

      // Rejecting Candidate #2 discards only Candidate #2 while Candidate #1 remains Ready for Review.
      const rejectedCand2 = await rpc.call<{ ok: boolean; taskDeleted: boolean }>('rejectEdits', {
        taskId: created.taskId,
        runId: 'run-2',
      });
      expect(rejectedCand2).toEqual({ ok: true, taskDeleted: false });
      await rpc.waitForState((s) => s.tasks.find((row) => row.id === created.taskId)?.candidates[1]?.status === 'rejected');

      await rpc.call('stopTask', { taskId: created.taskId, runId: 'run-3' });
      await rpc.waitForState((s) => s.tasks.find((row) => row.id === created.taskId)?.candidates[2]?.status === 'stopped');

      const accepted = await rpc.call<{ applied: boolean; files: string[] }>('acceptEdits', {
        taskId: created.taskId,
        runId: 'run-1',
      });
      expect(accepted).toEqual({ applied: true, files: ['README.md'] });
      expect(await readFile(path.join(projectDir, 'README.md'), 'utf8')).toBe('Minimal Greeting!\n');
      await expect(readFile(path.join(projectDir, 'notes', 'multi.txt'), 'utf8')).rejects.toThrow();

      // Rejecting a single-run task discards the submission and deletes the task immediately.
      await rpc.call('toggleMultiRun');
      const single = await rpc.call<{ taskId: string }>('createTask', { prompt: 'Rename the greeting' });
      await rpc.waitForState((s) => s.tasks.some((t) => t.id === single.taskId && t.status === 'review'));
      const rejectedSingle = await rpc.call<{ ok: boolean; taskDeleted: boolean }>('rejectEdits', { taskId: single.taskId });
      expect(rejectedSingle).toEqual({ ok: true, taskDeleted: true });
      await rpc.waitForState((s) => !s.tasks.some((t) => t.id === single.taskId));
    } finally {
      await rpc.close();
    }
  });

  it('supports branch-scoped planning (getPlan, createPlanTask, startPlanStep, clearPlan) over JSON-RPC', async () => {
    await mkdir(path.join(projectDir, '.git', 'refs', 'heads'), { recursive: true });
    await writeFile(path.join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(path.join(projectDir, 'README.md'), 'Baseline\n');

    const rpc = startRpcSession();
    try {
      await rpc.call('initialize');

      const initialPlan = await rpc.call<{ branch: string | null; filePath: string; exists: boolean }>('getPlan');
      expect(initialPlan.branch).toBe('main');
      expect(initialPlan.exists).toBe(false);
      expect(initialPlan.filePath.startsWith(dataDir)).toBe(true);

      const planTask = await rpc.call<{ taskId: string }>('createPlanTask', { prompt: 'Plan greeting rollout' });
      const reviewPlanState = await rpc.waitForState((s) => s.tasks.some((t) => t.id === planTask.taskId && t.status === 'review'));
      const planCard = reviewPlanState.tasks.find((t) => t.id === planTask.taskId)!;
      expect(planCard.files).toHaveLength(1);
      expect(planCard.files[0]?.path).toBe('warden:plan.md');
      expect(planCard.files[0]?.absolute).toBe(initialPlan.filePath);
      // The diff names the plan by its path, as Git headers do for every other file.
      expect(planCard.files[0]?.unifiedDiff).toContain(
        'diff --git a/warden:plan.md b/warden:plan.md\nnew file mode 100644\n--- /dev/null\n+++ b/warden:plan.md\n',
      );

      const acceptedPlan = await rpc.call<{ applied: boolean; files: string[] }>('acceptEdits', { taskId: planTask.taskId });
      expect(acceptedPlan).toEqual({ applied: true, files: ['warden:plan.md'] });

      const activePlan = await rpc.call<{
        exists: boolean;
        markdown: string;
        plan: { title: string; totalSteps: number; completedSteps: number };
      }>('getPlan');
      expect(activePlan.exists).toBe(true);
      expect(activePlan.plan).toMatchObject({ title: 'Release Plan', totalSteps: 2, completedSteps: 0 });

      const stepTask = await rpc.call<{ taskId: string }>('startPlanStep', { stepText: 'Update greeting header' });
      await rpc.waitForState((s) => s.tasks.some((t) => t.id === stepTask.taskId && t.status === 'review'));
      const acceptedStep = await rpc.call<{ applied: boolean; files: string[] }>('acceptEdits', { taskId: stepTask.taskId });
      expect(acceptedStep.applied).toBe(true);
      expect(await readFile(path.join(projectDir, 'notes', 'planned-step.txt'), 'utf8')).toBe('Completed: Update greeting header\n');

      const updatedPlan = await rpc.call<{ plan: { totalSteps: number; completedSteps: number } }>('getPlan');
      expect(updatedPlan.plan).toMatchObject({ totalSteps: 2, completedSteps: 1 });

      const cleared = await rpc.call<{ ok: boolean; branch: string | null }>('clearPlan');
      expect(cleared).toEqual({ ok: true, branch: 'main' });
      expect((await rpc.call<{ exists: boolean }>('getPlan')).exists).toBe(false);
    } finally {
      await rpc.close();
    }
  });

  it('picks up stateless CLI submissions live via DataDirectoryWatcher and preserves waiting reviews across RPC restarts', async () => {
    await writeFile(path.join(projectDir, 'README.md'), 'Baseline\n');
    const rpc1 = startRpcSession();
    let cliTaskId = '';
    try {
      await rpc1.call('initialize');

      // Run a task via the non-interactive CLI while rpc1 is already listening.
      const cliOut = new PassThrough();
      const cliErr = new PassThrough();
      const cliIn = new PassThrough();
      cliIn.end();
      let outStr = '';
      cliOut.setEncoding('utf8').on('data', (chunk) => (outStr += chunk));
      const code = await runCli(['run', '--wait', '--json', '--config', configPath, 'Rename the greeting'], {
        stdin: cliIn,
        stdout: cliOut,
        stderr: cliErr,
        isTTY: false,
        cwd: projectDir,
        homeDir,
        env: { ...process.env, XDG_DATA_HOME: dataDir, NO_COLOR: '1' },
      });
      expect(code).toBe(0);
      cliTaskId = (JSON.parse(outStr) as { taskId: string }).taskId;

      const observed = await rpc1.waitForState((s) => s.tasks.some((t) => t.id === cliTaskId && t.status === 'review'));
      expect(observed.tasks.find((t) => t.id === cliTaskId)?.summary).toBe('Change the greeting');
    } finally {
      await rpc1.close();
    }

    // Reopen a brand-new RPC session: the persisted submission is still Ready for Review and can be commented on and accepted!
    const rpc2 = startRpcSession();
    try {
      const init2 = await rpc2.call<RpcWorkbenchSnapshot>('initialize');
      const persistedCard = init2.tasks.find((t) => t.id === cliTaskId);
      expect(persistedCard?.status).toBe('review');
      expect(persistedCard?.files).toHaveLength(2);

      const accepted = await rpc2.call<{ applied: boolean; files: string[] }>('acceptEdits', { taskId: cliTaskId });
      expect(accepted.applied).toBe(true);
      expect(await readFile(path.join(projectDir, 'README.md'), 'utf8')).toBe('Proposed\n');
    } finally {
      await rpc2.close();
    }
  });

  it('drains piped JSON-RPC requests before stdin EOF and preserves waiting submissions when unconfigured RPC sees conflicting disk edits', async () => {
    await writeFile(path.join(projectDir, 'README.md'), 'Baseline\n');

    // Create a Ready for Review submission via CLI first.
    const cliOut = new PassThrough();
    const cliErr = new PassThrough();
    const cliIn = new PassThrough();
    cliIn.end();
    let createdOut = '';
    cliOut.setEncoding('utf8').on('data', (d) => (createdOut += d));
    const cliCode = await runCli(['run', '--wait', '--json', '--config', configPath, 'Rename the greeting'], {
      stdin: cliIn,
      stdout: cliOut,
      stderr: cliErr,
      isTTY: false,
      cwd: projectDir,
      homeDir,
      env: { ...process.env, XDG_DATA_HOME: dataDir, NO_COLOR: '1' },
    });
    expect(cliCode).toBe(0);
    const { taskId } = JSON.parse(createdOut) as { taskId: string };

    // 1. Pipe two JSON-RPC requests followed immediately by stdin EOF (`stdin.end()`).
    const pipedIn = new PassThrough();
    const pipedOut = new PassThrough();
    const pipedErr = new PassThrough();
    let rawLines = '';
    pipedOut.setEncoding('utf8').on('data', (d) => (rawLines += d));
    pipedIn.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getState', params: {} })}\n`);
    pipedIn.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'listTodos', params: {} })}\n`);
    pipedIn.end();

    const rpcExit = await runCli(['rpc', '--config', configPath], {
      stdin: pipedIn,
      stdout: pipedOut,
      stderr: pipedErr,
      isTTY: false,
      cwd: projectDir,
      homeDir,
      env: { ...process.env, XDG_DATA_HOME: dataDir, NO_COLOR: '1' },
    });
    expect(rpcExit).toBe(0);
    const responses = rawLines
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { id?: number; result?: unknown });
    expect(responses.find((r) => r.id === 1)?.result).toBeTruthy();
    expect(responses.find((r) => r.id === 2)?.result).toEqual({ todos: [] });

    // 2. Start an unconfigured RPC server (`acpAgents: {}`): saving a conflicting README.md must NOT destroy the waiting submission!
    const emptyConfigPath = path.join(tempRoot, 'empty-config.json');
    await writeFile(emptyConfigPath, JSON.stringify({ agent: 'acp', acpAgents: {} }));
    const unconfiguredIn = new PassThrough();
    const unconfiguredOut = new PassThrough();
    const unconfiguredErr = new PassThrough();
    const unconfiguredDone = runCli(['rpc', '--config', emptyConfigPath], {
      stdin: unconfiguredIn,
      stdout: unconfiguredOut,
      stderr: unconfiguredErr,
      isTTY: false,
      cwd: projectDir,
      homeDir,
      env: { ...process.env, XDG_DATA_HOME: dataDir, NO_COLOR: '1' },
    });
    unconfiguredIn.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize', params: {} })}\n`);
    await new Promise((r) => setTimeout(r, 100));
    await writeFile(path.join(projectDir, 'README.md'), 'Conflicting disk save\n');
    await new Promise((r) => setTimeout(r, 200));
    unconfiguredIn.write(`${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'shutdown', params: {} })}\n`);
    unconfiguredIn.end();
    await unconfiguredDone;

    // Verify submission is STILL in review (not wiped to failed)!
    const listOut = new PassThrough();
    const listIn = new PassThrough();
    listIn.end();
    let listJson = '';
    listOut.setEncoding('utf8').on('data', (d) => (listJson += d));
    await runCli(['list', '--json'], {
      stdin: listIn,
      stdout: listOut,
      stderr: new PassThrough(),
      isTTY: false,
      cwd: projectDir,
      homeDir,
      env: { ...process.env, XDG_DATA_HOME: dataDir, NO_COLOR: '1' },
    });
    const listed = JSON.parse(listJson) as { tasks: Array<{ id: string; phase: string }> };
    expect(listed.tasks.find((t) => t.id === taskId)?.phase).toBe('review');
  });
});
