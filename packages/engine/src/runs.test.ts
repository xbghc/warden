import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DataDirectoryWatcher, RunStore, editsFilePath, removeTaskArtifacts } from './runs.js';

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'warden-runs-'));
});
afterEach(() => rm(directory, { recursive: true, force: true }));

const openStore = () => new RunStore('/projects/app', path.join(directory, 'data'));

describe('RunStore and DataDirectoryWatcher', () => {
  it('persists, updates and removes stateless run and submission records', async () => {
    const runs = openStore();
    expect(await runs.load('task-1')).toBeUndefined();

    const nowIso = new Date().toISOString();
    await runs.create({
      schemaVersion: 1,
      taskId: 'task-1',
      prompt: 'Refactor helper',
      multi: false,
      candidates: [
        {
          runId: 'run-1',
          label: '#1',
          agentLabel: 'ACP',
          target: { kind: 'acp', profileId: 'local' },
          phase: 'running',
          updatedAt: nowIso,
          worker: { pid: process.pid, startedAt: nowIso, token: 'tok-1' },
          queuedComments: [],
        },
      ],
    });

    await runs.change('task-1', (run) => {
      run.candidates[0]!.phase = 'review';
      run.candidates[0]!.worker = undefined;
      run.candidates[0]!.submission = {
        id: 'sub-1',
        summary: 'Extracted helper',
        submittedAt: nowIso,
      };
    });

    const loaded = await openStore().load('task-1');
    expect(loaded?.candidates[0]).toMatchObject({
      phase: 'review',
      submission: { id: 'sub-1', summary: 'Extracted helper' },
    });

    const editFile = editsFilePath(runs.directory, 'task-1', false, 'run-1');
    const multiEditFile = editsFilePath(runs.directory, 'task-1', true, 'run-2');
    await mkdir(path.dirname(editFile), { recursive: true });
    await writeFile(editFile, '{"schemaVersion":1,"nextId":1,"records":[]}');
    await writeFile(multiEditFile, '{"schemaVersion":1,"nextId":1,"records":[]}');

    await removeTaskArtifacts(runs.directory, 'task-1');
    expect(await runs.load('task-1')).toBeUndefined();
    await expect(readFile(editFile, 'utf8')).rejects.toThrow();
    await expect(readFile(multiEditFile, 'utf8')).rejects.toThrow();
  });

  it('rejects damaged run files as state_invalid without overwriting them and blocks path traversal IDs', async () => {
    const runs = openStore();
    expect(() => runs.filePath('../escape')).toThrow(/Invalid task/);
    expect(() => editsFilePath(runs.directory, 'task-1', true, '../bad')).toThrow(/Invalid task/);

    await mkdir(runs.runsDirectory, { recursive: true });
    const file = runs.filePath('broken');
    for (const invalid of [
      '{bad json',
      JSON.stringify({ schemaVersion: 99 }),
      JSON.stringify({ schemaVersion: 1, taskId: 'broken', candidates: [] }),
      JSON.stringify({ schemaVersion: 1, taskId: 'broken', prompt: 'x', kind: 42, multi: false, candidates: [] }),
    ]) {
      await writeFile(file, invalid);
      await expect(runs.load('broken')).rejects.toMatchObject({ code: 'state_invalid' });
      expect(await readFile(file, 'utf8')).toBe(invalid);
    }

    // Legacy 1.16.x persisted runs containing deprecated `kind` and `stepKey` load cleanly without `state_invalid`.
    const nowIso = new Date().toISOString();
    await writeFile(
      runs.filePath('legacy-116'),
      JSON.stringify({
        schemaVersion: 1,
        taskId: 'legacy-116',
        prompt: 'Legacy step prompt',
        kind: 'plan',
        stepKey: 'define schema',
        multi: false,
        candidates: [
          {
            runId: 'run-1',
            label: '#1',
            agentLabel: 'ACP',
            target: { kind: 'acp', profileId: 'local' },
            phase: 'review',
            updatedAt: nowIso,
            submission: { id: 'sub-legacy', summary: 'Legacy summary', submittedAt: nowIso },
            queuedComments: [],
          },
        ],
      }),
    );
    const legacyLoaded = await runs.load('legacy-116');
    expect(legacyLoaded).toBeDefined();
    expect('kind' in legacyLoaded!).toBe(false);
    expect('stepKey' in legacyLoaded!).toBe(false);
    expect(legacyLoaded?.candidates[0]?.submission?.id).toBe('sub-legacy');
  });

  it('reconciles candidates whose background worker process exited abruptly to failed', async () => {
    const runs = openStore();
    const dummy = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    const deadPid = dummy.pid!;
    await new Promise<void>((resolve) => dummy.once('exit', () => resolve()));

    const pastIso = new Date(Date.now() - 5_000).toISOString();
    await runs.create({
      schemaVersion: 1,
      taskId: 'crashed',
      prompt: 'Fix parser',
      multi: false,
      candidates: [
        {
          runId: 'run-1',
          label: 'Local',
          agentLabel: 'Local',
          target: { kind: 'acp', profileId: 'local' },
          phase: 'running',
          updatedAt: pastIso,
          worker: { pid: deadPid, startedAt: pastIso, token: 'dead-tok' },
          queuedComments: [
            {
              id: 'c1',
              path: 'src/a.ts',
              startLine: 1,
              endLine: 1,
              side: 'proposed',
              body: 'orphaned comment',
            },
          ],
        },
      ],
    });

    const reconciled = await runs.loadReconciled('crashed');
    expect(reconciled?.candidates[0]).toMatchObject({
      phase: 'failed',
      queuedComments: [],
    });
    expect(reconciled?.candidates[0]?.detail).toContain('exited unexpectedly');
    expect(reconciled?.candidates[0]?.worker).toBeUndefined();
  });

  it('notifies on real state changes while ignoring transient .lock and .tmp files', async () => {
    const dataDir = path.join(directory, 'watched');
    let events = 0;
    const watcher = new DataDirectoryWatcher(
      dataDir,
      () => {
        events++;
      },
      20,
    );
    await watcher.start();
    try {
      await writeFile(path.join(dataDir, 'tasks.json.abc.tmp'), '{}');
      await mkdir(path.join(dataDir, 'tasks.json.lock')).catch(() => undefined);
      await mkdir(path.join(dataDir, 'runs', 't1.json.lock')).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 80));
      expect(events).toBe(0);

      await writeFile(path.join(dataDir, 'runs', 't1.json'), '{}');
      await vi.waitFor(() => expect(events).toBeGreaterThan(0), { timeout: 2_000 });

      const afterRun = events;
      await writeFile(path.join(dataDir, 'edits', 't1.json'), '{}');
      await vi.waitFor(() => expect(events).toBeGreaterThan(afterRun), { timeout: 2_000 });
    } finally {
      watcher.close();
    }
  });
});
