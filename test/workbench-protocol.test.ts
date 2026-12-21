import { describe, expect, it } from 'vitest';
import type { Task } from '@warden/shared';
import type { WorkbenchState } from '../packages/vscode/src/model.js';
import {
  buildFileTree,
  buildWorkbenchViewModel,
  cardsForTab,
  computeWorkbenchTabCounts,
  parseWorkbenchClientMessage,
  type TaskPreviewSummary,
  type WorkbenchClientMessage,
} from '../packages/vscode/src/webview/protocol.js';

const task = (id: string, title: string, overrides: Partial<Task> = {}): Task => ({
  id,
  title,
  createdAt: '2026-12-20T00:00:00.000Z',
  agent: { kind: 'acp' },
  status: 'open',
  branch: 'main',
  ...overrides,
});

const baseState = (overrides: Partial<WorkbenchState> = {}): WorkbenchState => ({
  folder: '/workspace/project',
  branch: 'main',
  loading: false,
  tasks: [],
  channel: 'acp',
  model: 'claude-haiku-5-5',
  agentConfiguration: { status: 'configured', count: 1 },
  agentReadiness: { status: 'ready' },
  ready: true,
  reviewing: [],
  running: [],
  activity: {},
  details: {},
  errors: [],
  ...overrides,
});

describe('workbench webview client message validation', () => {
  const valid: WorkbenchClientMessage[] = [
    { type: 'ready' },
    { type: 'configure-acp' },
    { type: 'toggle-multi-run' },
    { type: 'create-task', requestId: 'req-1', prompt: 'Validate session tokens' },
    { type: 'stop-task', taskId: 't-1' },
    { type: 'stop-task', taskId: 't-1', runId: 'run-2' },
    { type: 'accept-edits', taskId: 't-1' },
    { type: 'accept-edits', taskId: 't-1', runId: 'run-1' },
    { type: 'reject-edits', taskId: 't-1', comment: 'Handle missing exp claim' },
    { type: 'reject-edits', taskId: 't-1', comment: 'Handle missing exp claim', runId: 'run-2' },
    { type: 'reject-edits', taskId: 't-1', comment: '' },
    { type: 'open-diff', taskId: 't-1', path: 'src/auth/token.ts' },
    { type: 'open-diff', taskId: 't-1', path: 'src/auth/token.ts', runId: 'run-1' },
    { type: 'delete-task', taskId: 't-1' },
    { type: 'rename-task', taskId: 't-1' },
    { type: 'move-task', taskId: 't-1', offset: -1 },
    { type: 'move-task', taskId: 't-1', offset: 1 },
    { type: 'move-task-to-branch', taskId: 't-1' },
  ];

  it.each(valid)('accepts $type and strips untrusted fields', (message) => {
    expect(
      parseWorkbenchClientMessage({
        ...message,
        command: '/bin/sh',
        folder: '/etc',
      }),
    ).toEqual(message);
  });

  it.each([
    null,
    undefined,
    'ready',
    [],
    { type: 'unknown' },
    { type: 'create-task', requestId: 'r', prompt: '   ' },
    { type: 'create-task', requestId: '', prompt: 'valid' },
    { type: 'create-task', requestId: 'r', prompt: 'a\0b' },
    { type: 'create-task', requestId: 'r', prompt: 'x'.repeat(100_001) },
    { type: 'stop-task', taskId: '' },
    { type: 'stop-task', taskId: 't-1', runId: '' },
    { type: 'accept-edits', taskId: 't-1', runId: 'a\0b' },
    { type: 'open-diff', taskId: 't-1', path: '' },
    { type: 'open-diff', taskId: 't-1', path: 'a\0b' },
    { type: 'reject-edits', taskId: 't-1', comment: 'x'.repeat(20_001) },
    { type: 'move-task', taskId: 't-1', offset: 2 },
  ])('rejects invalid payloads: %j', (payload) => {
    expect(() => parseWorkbenchClientMessage(payload)).toThrow();
  });
});

describe('workbench card view-model builder', () => {
  it('distinguishes loading from ACP setup state before an agent is ready', () => {
    expect(
      buildWorkbenchViewModel(baseState({ loading: true, ready: false }), {
        setupRequired: false,
        previews: new Map(),
      }).mode,
    ).toBe('loading');

    expect(
      buildWorkbenchViewModel(baseState({ ready: false }), {
        setupRequired: true,
        previews: new Map(),
      }).mode,
    ).toBe('setup');
  });

  it('partitions review, running, ended, applied and other-branch tasks into Option B cards and footer groups', () => {
    const tasks: Task[] = [
      task('t-review', 'Validate session tokens'),
      task('t-run', 'Extract retry helper', { agent: { kind: 'anthropic', model: 'claude-sonnet-4-6' } }),
      task('t-nosub', 'Update billing webhook'),
      task('t-stop', 'Stopped refactor'),
      task('t-idle', 'Reloaded task', { branch: null }),
      task('t-done', 'Normalize proxy headers', { status: 'applied' }),
      task('t-other-1', 'OAuth callback', { branch: 'feat/oauth' }),
      task('t-other-2', 'OAuth tests', { branch: 'feat/oauth', status: 'applied' }),
    ];
    const previews = new Map<string, TaskPreviewSummary>([
      [
        't-review',
        {
          notices: ['Edit #1 cannot be applied: its original text is no longer in src/token.ts.'],
          files: [
            { path: 'src/token.ts', create: false },
            { path: 'src/token.test.ts', create: true },
          ],
        },
      ],
    ]);
    const state = baseState({
      tasks,
      reviewing: ['t-review'],
      running: ['t-run'],
      activity: {
        't-run': 'Running',
        't-nosub': 'No Submission',
        't-stop': 'Stopped',
      },
      details: {
        't-review': 'Added expiry validation.',
        't-nosub': 'The agent finished without submitting edits: Specify stripe or paddle.',
      },
      errors: [{ scope: 'task:t-review', message: 'Save or revert token.ts before accepting.' }],
    });

    const model = buildWorkbenchViewModel(state, {
      setupRequired: false,
      previews,
      waitingElsewhere: new Set(['t-other-1']),
    });

    expect(model.mode).toBe('ready');
    expect(model.branch).toBe('main');
    expect(model.cards).toEqual([
      {
        id: 't-review',
        title: 'Validate session tokens',
        channelLabel: 'ACP',
        status: 'review',
        statusLabel: 'Ready for Review',
        summary: 'Added expiry validation.',
        notices: ['Edit #1 cannot be applied: its original text is no longer in src/token.ts.', 'Save or revert token.ts before accepting.'],
        files: [
          { path: 'src/token.ts', create: false },
          { path: 'src/token.test.ts', create: true },
        ],
        canStop: false,
      },
      {
        id: 't-run',
        title: 'Extract retry helper',
        channelLabel: 'Anthropic · claude-sonnet-4-6',
        status: 'running',
        statusLabel: 'Reading files & proposing edits…',
        notices: [],
        files: [],
        canStop: true,
      },
      {
        id: 't-nosub',
        title: 'Update billing webhook',
        channelLabel: 'ACP',
        status: 'no_submission',
        statusLabel: 'No Submission',
        summary: 'The agent finished without submitting edits: Specify stripe or paddle.',
        notices: [],
        files: [],
        canStop: false,
      },
      {
        id: 't-stop',
        title: 'Stopped refactor',
        channelLabel: 'ACP',
        status: 'stopped',
        statusLabel: 'Stopped',
        summary: 'Stopped before submitting edits.',
        notices: [],
        files: [],
        canStop: false,
      },
      {
        id: 't-idle',
        title: 'Reloaded task',
        channelLabel: 'ACP',
        status: 'idle',
        statusLabel: 'Inactive',
        summary: 'Session ended when the previous window closed.',
        notices: [],
        files: [],
        canStop: false,
      },
    ]);
    expect(model.applied).toEqual([{ id: 't-done', title: 'Normalize proxy headers' }]);
    expect(model.branches).toEqual([
      {
        branch: 'feat/oauth',
        tasks: [
          { id: 't-other-1', title: 'OAuth callback', statusLabel: 'Review waiting', canStop: false },
          { id: 't-other-2', title: 'OAuth tests', statusLabel: 'Applied', canStop: false },
        ],
      },
    ]);
    expect(computeWorkbenchTabCounts(model)).toEqual({
      active: 5,
      review: 1,
      applied: 1,
      branches: 2,
    });
    expect(cardsForTab(model, 'active').map((card) => card.id)).toEqual(['t-review', 't-run', 't-nosub', 't-stop', 't-idle']);
    expect(cardsForTab(model, 'review').map((card) => card.id)).toEqual(['t-review']);
  });

  it('computes zero tab counts for an empty ready workbench and sums tasks across multiple other branches', () => {
    const emptyModel = buildWorkbenchViewModel(baseState(), { setupRequired: false, previews: new Map() });
    expect(computeWorkbenchTabCounts(emptyModel)).toEqual({
      active: 0,
      review: 0,
      applied: 0,
      branches: 0,
    });
    expect(cardsForTab(emptyModel, 'review')).toEqual([]);

    const multiBranchModel = buildWorkbenchViewModel(
      baseState({
        tasks: [task('b1', 'One', { branch: 'feat/a' }), task('b2', 'Two', { branch: 'feat/a' }), task('b3', 'Three', { branch: 'fix/b' })],
      }),
      { setupRequired: false, previews: new Map() },
    );
    expect(computeWorkbenchTabCounts(multiBranchModel)).toEqual({
      active: 0,
      review: 0,
      applied: 0,
      branches: 3,
    });

    const queuedModel = buildWorkbenchViewModel(
      baseState({
        tasks: [task('r1', 'One'), task('r2', 'Two')],
        running: ['r1', 'r2'],
        naming: ['r1'],
        activity: { r1: 'Running', r2: 'Running' },
        progress: {
          r2: { activeAction: 'editing', activeFile: 'src/auth/token.ts', editCount: 2 },
        },
        queuedComments: { r1: 1, r2: 3 },
      }),
      { setupRequired: false, previews: new Map() },
    );
    expect(queuedModel.cards.map((card) => ({ id: card.id, naming: card.naming, statusLabel: card.statusLabel, editCount: card.editCount }))).toEqual([
      { id: 'r1', naming: true, statusLabel: 'Reading files & proposing edits… · 1 queued comment', editCount: undefined },
      { id: 'r2', naming: undefined, statusLabel: 'Editing src/auth/token.ts · 3 queued comments', editCount: 2 },
    ]);
  });

  it('builds a single Multi-Run card with candidate tabs, live ready ratios and candidate-scoped errors', () => {
    const model = buildWorkbenchViewModel(
      baseState({
        multiRunEnabled: true,
        multiRunCount: 2,
        tasks: [task('m1', 'Fix session leak')],
        reviewing: ['m1'],
        running: ['m1'],
        candidates: {
          m1: [
            {
              runId: 'run-1',
              label: 'Minimal',
              agentLabel: 'Claude ACP',
              promptNote: 'Keep diff minimal',
              editsFile: '/tmp/m1.run-1.json',
              reviewing: true,
              running: false,
              canStop: false,
              activity: 'Running',
              detail: 'Guard missing token',
              queuedComments: 0,
            },
            {
              runId: 'run-2',
              label: 'Thorough',
              agentLabel: 'Codex ACP',
              editsFile: '/tmp/m1.run-2.json',
              reviewing: false,
              running: true,
              canStop: true,
              activity: 'Running',
              queuedComments: 1,
            },
          ],
        },
        errors: [{ scope: 'task:m1:run-1', message: 'Save or revert auth.ts before accepting.' }],
      }),
      {
        setupRequired: false,
        previews: new Map(),
        candidatePreviews: new Map([
          [
            'm1:run-1',
            {
              notices: [],
              files: [{ path: 'src/auth.ts', create: false }],
            },
          ],
        ]),
      },
    );

    expect(model.multiRunEnabled).toBe(true);
    expect(model.multiRunCount).toBe(2);
    expect(computeWorkbenchTabCounts(model)).toEqual({ active: 1, review: 1, applied: 0, branches: 0 });
    expect(model.cards).toHaveLength(1);
    const card = model.cards[0]!;
    expect(card.status).toBe('review');
    expect(card.statusLabel).toBe('Ready for Review · 1/2');
    expect(card.canStop).toBe(true);
    expect(card.candidates).toEqual([
      {
        runId: 'run-1',
        label: 'Minimal',
        agentLabel: 'Claude ACP',
        promptNote: 'Keep diff minimal',
        status: 'review',
        statusLabel: 'Ready for Review',
        summary: 'Guard missing token',
        notices: ['Save or revert auth.ts before accepting.'],
        files: [{ path: 'src/auth.ts', create: false }],
        canStop: false,
      },
      {
        runId: 'run-2',
        label: 'Thorough',
        agentLabel: 'Codex ACP',
        status: 'running',
        statusLabel: 'Reading files & proposing edits… · 1 queued comment',
        notices: [],
        files: [],
        canStop: true,
      },
    ]);
  });

  it('groups changed diff files into a sorted folder tree and compacts single-child folder chains', () => {
    expect(buildFileTree([{ path: 'README.md', create: false }])).toEqual([{ kind: 'file', name: 'README.md', path: 'README.md', create: false }]);

    const tree = buildFileTree([
      { path: 'README.md', create: false },
      { path: 'packages/vscode/src/webview/styles.css', create: false },
      { path: 'packages/vscode/src/webview/client.ts', create: false },
      { path: 'packages/vscode/src/webview/file-tree.ts', create: true },
      { path: 'packages/vscode/src/workbench.ts', create: false },
      { path: 'packages\\engine\\src\\edits\\session.ts', create: false },
    ]);

    expect(tree).toEqual([
      {
        kind: 'folder',
        name: 'packages',
        folderPath: 'packages',
        fileCount: 5,
        children: [
          {
            kind: 'folder',
            name: 'engine/src/edits',
            folderPath: 'packages/engine/src/edits',
            fileCount: 1,
            children: [
              {
                kind: 'file',
                name: 'session.ts',
                path: 'packages\\engine\\src\\edits\\session.ts',
                create: false,
              },
            ],
          },
          {
            kind: 'folder',
            name: 'vscode/src',
            folderPath: 'packages/vscode/src',
            fileCount: 4,
            children: [
              {
                kind: 'folder',
                name: 'webview',
                folderPath: 'packages/vscode/src/webview',
                fileCount: 3,
                children: [
                  { kind: 'file', name: 'client.ts', path: 'packages/vscode/src/webview/client.ts', create: false },
                  { kind: 'file', name: 'file-tree.ts', path: 'packages/vscode/src/webview/file-tree.ts', create: true },
                  { kind: 'file', name: 'styles.css', path: 'packages/vscode/src/webview/styles.css', create: false },
                ],
              },
              { kind: 'file', name: 'workbench.ts', path: 'packages/vscode/src/workbench.ts', create: false },
            ],
          },
        ],
      },
      { kind: 'file', name: 'README.md', path: 'README.md', create: false },
    ]);
  });
});
