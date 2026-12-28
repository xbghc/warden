import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AcpProfile } from './acp/contracts.js';
import {
  acceptPersistedCandidate,
  commentOnPersistedCandidate,
  executeCandidateTurn,
  flushPersistedQueuedComments,
  resolveCandidateSelector,
  signalForeignWorker,
  startStaleRevisionIfReview,
  stopPersistedTask,
} from './coordinator.js';
import { fileEditStore } from './edits/session.js';
import { PlanStore } from './plan-store.js';
import { RunStore, editsFilePath, type PersistedCandidateState } from './runs.js';
import { TaskStore } from './tasks.js';

let tempRoot: string;
let folder: string;
let dataDir: string;

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'warden-coord-'));
  folder = path.join(tempRoot, 'project');
  dataDir = path.join(tempRoot, 'data');
  await mkdir(path.join(folder, '.git'), { recursive: true });
  await writeFile(path.join(folder, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await writeFile(path.join(folder, 'app.ts'), 'export const count = 1;\n');
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

function openStores() {
  const tasks = new TaskStore(folder, dataDir);
  const runs = new RunStore(folder, dataDir);
  const plans = new PlanStore(folder, dataDir);
  return { tasks, runs, plans };
}

function fixtureProfile(): AcpProfile {
  return {
    id: 'fixture',
    label: 'Fixture ACP',
    command: process.execPath,
    args: [path.resolve('test/fixtures/acp-agent.mjs'), path.join(tempRoot, 'acp.jsonl'), 'workbench'],
  };
}

describe('stateless coordinator security, concurrency and lifecycle', () => {
  it('never sends SIGTERM to shared non-detached worker PIDs and cooperatively stops in-flight turns via RunStore', async () => {
    // Spawn a benign helper process representing a shared host (such as VS Code ExtHost or warden rpc).
    const hostDummy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const hostPid = hostDummy.pid!;
    try {
      signalForeignWorker({
        pid: hostPid,
        startedAt: new Date().toISOString(),
        token: 'shared-tok',
        // detached is omitted/false for shared hosts
      });
      // Host process must still be alive.
      expect(() => process.kill(hostPid, 0)).not.toThrow();
    } finally {
      hostDummy.kill('SIGKILL');
    }

    // Start an in-process held turn and stop it externally via stopPersistedTask without aborting callerSignal.
    const { tasks, runs, plans } = openStores();
    const task = await tasks.create({ title: 'Hold task', agent: { kind: 'acp' }, branch: 'main' });
    const nowIso = new Date().toISOString();
    await runs.create({
      schemaVersion: 1,
      taskId: task.id,
      prompt: 'Hold task',
      kind: 'task',
      multi: false,
      candidates: [
        {
          runId: 'run-1',
          label: 'Fixture',
          agentLabel: 'Fixture',
          target: { kind: 'acp', profileId: 'fixture' },
          phase: 'running',
          updatedAt: nowIso,
          worker: { pid: process.pid, startedAt: nowIso, token: 'tok-hold' },
          queuedComments: [],
        },
      ],
    });

    const profile = fixtureProfile();
    let spawnedPid: number | undefined;
    const turnPromise = executeCandidateTurn({
      folder,
      taskId: task.id,
      runId: 'run-1',
      token: 'tok-hold',
      tasks,
      runs,
      plans,
      resolveProfile: () => profile,
      allowedTools: () => ['*'],
      client: () => ({}) as Anthropic,
      onSessionChange: (session) => {
        const pid = session?.process()?.pid;
        if (pid) spawnedPid = pid;
      },
    });

    await vi.waitFor(
      async () => {
        const r = await runs.load(task.id);
        expect(r?.candidates[0]?.phase).toBe('running');
      },
      { timeout: 5_000 },
    );
    await new Promise((r) => setTimeout(r, 150));

    const stopped = await stopPersistedTask(runs, task.id);
    expect(stopped.stoppedRuns).toEqual(['run-1']);
    const outcome = await turnPromise;
    expect(outcome).toEqual({ outcome: 'stopped' });
    expect((await runs.load(task.id))?.candidates[0]?.phase).toBe('stopped');
    if (spawnedPid) {
      await vi.waitFor(() => expect(() => process.kill(spawnedPid!, 0)).toThrow(), { timeout: 3_000 });
    }
  });

  it('prevents double-apply corruption on concurrent same-task accepts and serializes cross-task accepts under apply.lock', async () => {
    const { tasks, runs, plans } = openStores();
    const task = await tasks.create({ title: 'Additive edit', agent: { kind: 'acp' }, branch: 'main' });
    const nowIso = new Date().toISOString();
    await runs.create({
      schemaVersion: 1,
      taskId: task.id,
      prompt: 'Add second export',
      kind: 'task',
      multi: false,
      candidates: [
        {
          runId: 'run-1',
          label: '#1',
          agentLabel: 'ACP',
          target: { kind: 'acp', profileId: 'fixture' },
          phase: 'review',
          updatedAt: nowIso,
          submission: { id: 'sub-1', summary: 'Add second export', submittedAt: nowIso },
          queuedComments: [],
        },
      ],
    });
    // Additive edit whose newText contains oldText once: double application would corrupt app.ts!
    await fileEditStore(editsFilePath(dataDir, task.id, false, 'run-1')).save({
      schemaVersion: 1,
      nextId: 2,
      records: [
        {
          id: 1,
          kind: 'edit',
          path: 'app.ts',
          oldText: 'export const count = 1;',
          newText: 'export const count = 1;\nexport const extra = 2;',
        },
      ],
    });

    const results = await Promise.allSettled([
      acceptPersistedCandidate({ folder, taskId: task.id, tasks, runs, plans }),
      acceptPersistedCandidate({ folder, taskId: task.id, tasks, runs, plans }),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(await readFile(path.join(folder, 'app.ts'), 'utf8')).toBe('export const count = 1;\nexport const extra = 2;\n');
    expect((await tasks.task(task.id)).status).toBe('applied');
    expect(await runs.load(task.id)).toBeUndefined();

    // Two distinct tasks touching the same line accepted concurrently: first wins, second detects stale edit without clobbering.
    await writeFile(path.join(folder, 'app.ts'), 'export const base = 0;\n');
    const tA = await tasks.create({ title: 'Task A', agent: { kind: 'acp' }, branch: 'main' });
    const tB = await tasks.create({ title: 'Task B', agent: { kind: 'acp' }, branch: 'main' });
    for (const [t, val] of [
      [tA, '10'],
      [tB, '20'],
    ] as const) {
      await runs.create({
        schemaVersion: 1,
        taskId: t.id,
        prompt: `Set ${val}`,
        kind: 'task',
        multi: false,
        candidates: [
          {
            runId: 'run-1',
            label: '#1',
            agentLabel: 'ACP',
            target: { kind: 'acp', profileId: 'fixture' },
            phase: 'review',
            updatedAt: nowIso,
            submission: { id: `sub-${val}`, summary: `Set ${val}`, submittedAt: nowIso },
            queuedComments: [],
          },
        ],
      });
      await fileEditStore(editsFilePath(dataDir, t.id, false, 'run-1')).save({
        schemaVersion: 1,
        nextId: 2,
        records: [{ id: 1, kind: 'edit', path: 'app.ts', oldText: 'export const base = 0;', newText: `export const base = ${val};` }],
      });
    }

    const [outA, outB] = await Promise.all([
      acceptPersistedCandidate({ folder, taskId: tA.id, tasks, runs, plans }),
      acceptPersistedCandidate({ folder, taskId: tB.id, tasks, runs, plans }),
    ]);
    expect(outA.applied !== outB.applied).toBe(true);
    const winningVal = outA.applied ? '10' : '20';
    expect(await readFile(path.join(folder, 'app.ts'), 'utf8')).toBe(`export const base = ${winningVal};\n`);
  });

  it('preserves valid ACP submissions when the agent exits non-zero after submit and promotes crashed post-submit workers', async () => {
    const { tasks, runs, plans } = openStores();
    await writeFile(path.join(folder, 'README.md'), 'Baseline\n');
    const task = await tasks.create({ title: 'Post-submit exit', agent: { kind: 'acp' }, branch: 'main' });
    const nowIso = new Date().toISOString();
    await runs.create({
      schemaVersion: 1,
      taskId: task.id,
      prompt: 'Submit then crash',
      kind: 'task',
      multi: false,
      candidates: [
        {
          runId: 'run-1',
          label: 'Fixture',
          agentLabel: 'Fixture',
          target: { kind: 'acp', profileId: 'fixture' },
          phase: 'running',
          updatedAt: nowIso,
          worker: { pid: process.pid, startedAt: nowIso, token: 'tok-crash' },
          queuedComments: [],
        },
      ],
    });

    const profile = fixtureProfile();
    const connectionFailures: string[] = [];
    const outcome = await executeCandidateTurn({
      folder,
      taskId: task.id,
      runId: 'run-1',
      token: 'tok-crash',
      tasks,
      runs,
      plans,
      resolveProfile: () => profile,
      allowedTools: () => ['*'],
      client: () => ({}) as Anthropic,
      onConnectionFailed: (_p, msg) => connectionFailures.push(msg),
    });

    expect(outcome.outcome).toBe('review');
    expect(connectionFailures).toEqual([]);
    const persisted = await runs.load(task.id);
    expect(persisted?.candidates[0]).toMatchObject({
      phase: 'review',
      submission: { summary: 'Submitted before agent crash' },
    });

    // Also verify RunStore.loadReconciled promotes a dead worker that crashed right after persisting submission metadata.
    const dead = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    const deadPid = dead.pid!;
    await new Promise<void>((resolve) => dead.once('exit', () => resolve()));
    const pastIso = new Date(Date.now() - 5_000).toISOString();
    await runs.create({
      schemaVersion: 1,
      taskId: 'post-submit-host-crash',
      prompt: 'Refactor',
      kind: 'task',
      multi: false,
      candidates: [
        {
          runId: 'run-1',
          label: '#1',
          agentLabel: 'ACP',
          target: { kind: 'acp', profileId: 'fixture' },
          phase: 'running',
          updatedAt: pastIso,
          worker: { pid: deadPid, startedAt: pastIso, token: 'dead-post-submit' },
          submission: { id: 'sub-saved', summary: 'Saved right before host crash', submittedAt: pastIso },
          queuedComments: [],
        },
      ],
    });
    const reconciled = await runs.loadReconciled('post-submit-host-crash');
    expect(reconciled?.candidates[0]).toMatchObject({
      phase: 'review',
      submission: { id: 'sub-saved', summary: 'Saved right before host crash' },
    });
  });

  it('distinguishes shutdown aborts (failed) from user stops (stopped), guards off-branch revisions, and cleans Multi-Run artifacts', async () => {
    const { tasks, runs, plans } = openStores();
    const profile = fixtureProfile();

    // 1. Shutdown abort marks interrupted turn as failed rather than stopped.
    const tShutdown = await tasks.create({ title: 'Reloaded mid-turn', agent: { kind: 'acp' }, branch: 'main' });
    const nowIso = new Date().toISOString();
    await runs.create({
      schemaVersion: 1,
      taskId: tShutdown.id,
      prompt: 'Hold task',
      kind: 'task',
      multi: false,
      candidates: [
        {
          runId: 'run-1',
          label: 'Fixture',
          agentLabel: 'Fixture',
          target: { kind: 'acp', profileId: 'fixture' },
          phase: 'running',
          updatedAt: nowIso,
          worker: { pid: process.pid, startedAt: nowIso, token: 'tok-shutdown' },
          queuedComments: [],
        },
      ],
    });
    const shutdownCtrl = new AbortController();
    const shutdownTurn = executeCandidateTurn({
      folder,
      taskId: tShutdown.id,
      runId: 'run-1',
      token: 'tok-shutdown',
      tasks,
      runs,
      plans,
      resolveProfile: () => profile,
      allowedTools: () => ['*'],
      client: () => ({}) as Anthropic,
      signal: shutdownCtrl.signal,
    });
    await new Promise((r) => setTimeout(r, 120));
    shutdownCtrl.abort('shutdown');
    const shutdownOut = await shutdownTurn;
    expect(shutdownOut.outcome).toBe('failed');
    expect((await runs.load(tShutdown.id))?.candidates[0]?.phase).toBe('failed');

    // 2. Off-branch startStaleRevisionIfReview and flushPersistedQueuedComments keep waiting submission intact.
    const tBranch = await tasks.create({ title: 'Branch guarded', agent: { kind: 'acp' }, branch: 'main' });
    await runs.create({
      schemaVersion: 1,
      taskId: tBranch.id,
      prompt: 'Edit app',
      kind: 'task',
      multi: false,
      candidates: [
        {
          runId: 'run-1',
          label: 'Fixture',
          agentLabel: 'Fixture',
          target: { kind: 'acp', profileId: 'fixture' },
          phase: 'review',
          updatedAt: nowIso,
          submission: { id: 'sub-keep', summary: 'Keep me', submittedAt: nowIso },
          queuedComments: [{ id: 'c1', path: 'app.ts', startLine: 1, endLine: 1, side: 'proposed', body: 'queued' }],
        },
      ],
    });
    await writeFile(path.join(folder, '.git', 'HEAD'), 'ref: refs/heads/other\n');
    const staleAttempt = await startStaleRevisionIfReview({
      folder,
      tasks,
      runs,
      taskId: tBranch.id,
      runId: 'run-1',
      expectedSubmissionId: 'sub-keep',
      failures: [{ id: 1, reason: 'mismatch' }],
    });
    expect(staleAttempt).toEqual({ started: false });
    const flushAttempt = await flushPersistedQueuedComments({ folder, tasks, runs, taskId: tBranch.id });
    expect(flushAttempt).toEqual([]);
    const preserved = await runs.load(tBranch.id);
    expect(preserved?.candidates[0]?.phase).toBe('review');
    expect(preserved?.candidates[0]?.submission?.id).toBe('sub-keep');
    expect(preserved?.candidates[0]?.queuedComments).toHaveLength(1);

    // 3. validateRevisionTarget failure leaves Ready for Review submission intact on commentOnPersistedCandidate.
    await writeFile(path.join(folder, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await expect(
      commentOnPersistedCandidate({
        folder,
        taskId: tBranch.id,
        comment: 'Revise',
        validateRevisionTarget: () => {
          throw new Error('ACP profile missing');
        },
        tasks,
        runs,
      }),
    ).rejects.toThrow('ACP profile missing');
    expect((await runs.load(tBranch.id))?.candidates[0]?.phase).toBe('review');
    expect((await runs.load(tBranch.id))?.candidates[0]?.submission?.id).toBe('sub-keep');

    // 4. Multi-Run accept while sibling turn is active removes all run/edit artifacts cleanly.
    const tMulti = await tasks.create({ title: 'Multi accept cleanup', agent: { kind: 'acp' }, branch: 'main' });
    await runs.create({
      schemaVersion: 1,
      taskId: tMulti.id,
      prompt: 'Hold task',
      kind: 'task',
      multi: true,
      candidates: [
        {
          runId: 'run-1',
          label: 'Fast',
          agentLabel: 'Fixture',
          target: { kind: 'acp', profileId: 'fixture' },
          phase: 'review',
          updatedAt: nowIso,
          submission: { id: 'sub-m1', summary: 'Fast change', submittedAt: nowIso },
          queuedComments: [],
        },
        {
          runId: 'run-2',
          label: 'fast',
          agentLabel: 'Fixture',
          target: { kind: 'acp', profileId: 'fixture' },
          phase: 'running',
          updatedAt: nowIso,
          worker: { pid: process.pid, startedAt: nowIso, token: 'tok-m2' },
          queuedComments: [],
        },
      ],
    });
    await fileEditStore(editsFilePath(dataDir, tMulti.id, true, 'run-1')).save({
      schemaVersion: 1,
      nextId: 2,
      records: [{ id: 1, kind: 'file', path: 'multi-out.txt', content: 'ok\n' }],
    });
    await fileEditStore(editsFilePath(dataDir, tMulti.id, true, 'run-2')).save({
      schemaVersion: 1,
      nextId: 2,
      records: [{ id: 1, kind: 'file', path: 'multi-sibling.txt', content: 'discard\n' }],
    });

    // Exact-case selector disambiguates 'Fast' vs 'fast' cleanly.
    expect(resolveCandidateSelector((await runs.load(tMulti.id))!.candidates, 'Fast').runId).toBe('run-1');
    expect(resolveCandidateSelector((await runs.load(tMulti.id))!.candidates, 'fast').runId).toBe('run-2');

    const sibTurn = executeCandidateTurn({
      folder,
      taskId: tMulti.id,
      runId: 'run-2',
      token: 'tok-m2',
      tasks,
      runs,
      plans,
      resolveProfile: () => profile,
      allowedTools: () => ['*'],
      client: () => ({}) as Anthropic,
    });
    await new Promise((r) => setTimeout(r, 120));
    const accepted = await acceptPersistedCandidate({ folder, taskId: tMulti.id, runSelector: 'Fast', tasks, runs, plans });
    expect(accepted.applied).toBe(true);
    await sibTurn;
    const leftoverEdits = (await readdir(path.join(dataDir, 'edits')).catch(() => [])).filter((f) => f.startsWith(tMulti.id));
    expect(leftoverEdits).toEqual([]);
    expect(await runs.load(tMulti.id)).toBeUndefined();
  });

  it('reports explicit ambiguity on duplicate Multi-Run labels and auto-selects the sole commentable candidate', () => {
    const base: Omit<PersistedCandidateState, 'runId' | 'label' | 'phase'> = {
      agentLabel: 'ACP',
      target: { kind: 'acp', profileId: 'local' },
      updatedAt: new Date().toISOString(),
      queuedComments: [],
    };
    const dupes: PersistedCandidateState[] = [
      { ...base, runId: 'run-1', label: 'Same', phase: 'review' },
      { ...base, runId: 'run-2', label: 'Same', phase: 'review' },
    ];
    expect(() => resolveCandidateSelector(dupes, 'Same')).toThrow(/ambiguous/);

    const oneRunning: PersistedCandidateState[] = [
      { ...base, runId: 'run-1', label: 'Rejected', phase: 'rejected' },
      { ...base, runId: 'run-2', label: 'Active', phase: 'running' },
    ];
    expect(resolveCandidateSelector(oneRunning, undefined, false).runId).toBe('run-2');
  });
});
