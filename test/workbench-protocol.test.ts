import { describe, expect, it } from 'vitest';
import type { Task } from '@warden/shared';
import type { WorkbenchState } from '../packages/vscode/src/model.js';
import {
  appendInputHistory,
  buildFileTree,
  buildWorkbenchViewModel,
  ComposerHistory,
  cardsForTab,
  computeWorkbenchTabCounts,
  MAX_INPUT_HISTORY,
  parseWorkbenchClientMessage,
  sanitizeInputHistory,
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
    { type: 'create-plan-task', requestId: 'req-plan-1', prompt: 'Design token rotation steps' },
    { type: 'start-plan-step', line: 6, stepText: 'Extract token parser into src/auth/token.ts' },
    { type: 'open-plan-editor' },
    { type: 'clear-plan' },
    { type: 'stop-task', taskId: 't-1' },
    { type: 'stop-task', taskId: 't-1', runId: 'run-2' },
    { type: 'accept-edits', taskId: 't-1' },
    { type: 'accept-edits', taskId: 't-1', runId: 'run-1' },
    { type: 'reject-edits', taskId: 't-1' },
    { type: 'reject-edits', taskId: 't-1', runId: 'run-2' },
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
    { type: 'create-plan-task', requestId: 'r', prompt: '   ' },
    { type: 'create-plan-task', requestId: '', prompt: 'valid' },
    { type: 'start-plan-step', line: 0, stepText: 'Step' },
    { type: 'start-plan-step', line: 2, stepText: '   ' },
    { type: 'start-plan-step', line: 2, stepText: 'a\0b' },
    { type: 'stop-task', taskId: '' },
    { type: 'stop-task', taskId: 't-1', runId: '' },
    { type: 'accept-edits', taskId: 't-1', runId: 'a\0b' },
    { type: 'open-diff', taskId: 't-1', path: '' },
    { type: 'open-diff', taskId: 't-1', path: 'a\0b' },
    { type: 'reject-edits', taskId: '' },
    { type: 'reject-edits', taskId: 't-1', runId: 'a\0b' },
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
    expect(
      buildFileTree(
        [
          { path: 'src/index.ts', create: false },
          { path: 'warden:plan.md', create: true },
        ],
        'feat/plan',
      ),
    ).toEqual([
      { kind: 'file', name: 'Plan (feat/plan)', path: 'warden:plan.md', create: true },
      {
        kind: 'folder',
        name: 'src',
        folderPath: 'src',
        fileCount: 1,
        children: [{ kind: 'file', name: 'index.ts', path: 'src/index.ts', create: false }],
      },
    ]);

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

  it('exposes non-empty inputHistory in the ready view model', () => {
    const withHistory = buildWorkbenchViewModel(
      baseState({
        inputHistory: ['First task', 'Second task'],
      }),
      { setupRequired: false, previews: new Map() },
    );
    expect(withHistory.inputHistory).toEqual(['First task', 'Second task']);

    const emptyHistory = buildWorkbenchViewModel(baseState({ inputHistory: [] }), { setupRequired: false, previews: new Map() });
    expect(emptyHistory.inputHistory).toBeUndefined();
  });

  it('builds two-sided plan state, planCards and live step statuses without mixing task and plan input histories', () => {
    const planMarkdown = [
      '# Auth Rollout',
      '',
      'Stage token validation before rotating signing keys.',
      '',
      '## Phase 1',
      '- [x] Audit session middleware',
      '- [ ] Add expiry check in `src/auth.ts`',
      '- [ ] Rotate signing keys',
      '- [ ] Remove legacy fallback',
    ].join('\n');

    const model = buildWorkbenchViewModel(
      baseState({
        face: 'plan',
        planMarkdown,
        inputHistory: ['Task prompt'],
        planInputHistory: ['Plan auth rollout'],
        planTasks: ['t-plan-run'],
        stepTasks: {
          't-step-run': 'Rotate signing keys',
        },
        tasks: [
          task('t-plan-run', 'Refine phase 2'),
          task('t-plan-only-review', 'Draft initial plan'),
          task('t-step-review', 'Add expiry check in src/auth.ts'),
          task('t-step-run', 'Rotate signing keys'),
        ],
        running: ['t-plan-run', 't-step-run'],
        reviewing: ['t-plan-only-review', 't-step-review'],
        activity: {
          't-plan-run': 'Running',
          't-step-run': 'Running',
        },
        progress: {
          't-plan-run': { activeAction: 'editing', activeFile: 'warden:plan.md', editCount: 1 },
        },
        details: {
          't-plan-only-review': 'Proposed rollout checklist',
          't-step-review': 'Validate expiry and check off step',
        },
      }),
      {
        setupRequired: false,
        previews: new Map<string, TaskPreviewSummary>([
          [
            't-plan-only-review',
            {
              notices: [],
              files: [{ path: 'warden:plan.md', create: false }],
            },
          ],
          [
            't-step-review',
            {
              notices: [],
              files: [
                { path: 'warden:plan.md', create: false },
                { path: 'src/auth.ts', create: false },
              ],
              checkedPlanSteps: ['Add expiry check in `src/auth.ts`'],
            },
          ],
        ]),
      },
    );

    expect(model.face).toBe('plan');
    expect(model.inputHistory).toEqual(['Task prompt']);
    expect(model.planInputHistory).toEqual(['Plan auth rollout']);
    expect(model.planCards?.map((card) => ({ id: card.id, status: card.status, statusLabel: card.statusLabel }))).toEqual([
      { id: 't-plan-run', status: 'running', statusLabel: 'Editing branch plan' },
      { id: 't-plan-only-review', status: 'review', statusLabel: 'Ready for Review' },
    ]);
    expect(model.plan).toEqual({
      title: 'Auth Rollout',
      summary: 'Stage token validation before rotating signing keys.',
      totalSteps: 4,
      completedSteps: 1,
      sections: [
        {
          heading: 'Phase 1',
          steps: [
            { line: 6, text: 'Audit session middleware', status: 'done' },
            { line: 7, text: 'Add expiry check in `src/auth.ts`', status: 'review', taskId: 't-step-review' },
            { line: 8, text: 'Rotate signing keys', status: 'running', taskId: 't-step-run' },
            { line: 9, text: 'Remove legacy fallback', status: 'todo' },
          ],
        },
      ],
    });
  });
});

describe('composer input history and Up/Down navigation', () => {
  it('sanitizes stored history, deduplicates repeated prompts to the newest slot, and caps length', () => {
    expect(sanitizeInputHistory(null)).toEqual([]);
    expect(sanitizeInputHistory('not-an-array')).toEqual([]);
    expect(sanitizeInputHistory(['  alpha  ', '', '   ', 42, 'bad\0nul', 'beta', 'alpha', 'x'.repeat(100_001)])).toEqual(['beta', 'alpha']);

    let list: string[] = [];
    for (let i = 1; i <= MAX_INPUT_HISTORY + 5; i++) {
      list = appendInputHistory(list, `Task #${i}`);
    }
    expect(list).toHaveLength(MAX_INPUT_HISTORY);
    expect(list[0]).toBe('Task #6');
    expect(list.at(-1)).toBe(`Task #${MAX_INPUT_HISTORY + 5}`);

    // Re-submitting an existing prompt moves it to the end instead of duplicating it.
    list = appendInputHistory(list, '  Task #10  ');
    expect(list).toHaveLength(MAX_INPUT_HISTORY);
    expect(list.filter((item) => item === 'Task #10')).toEqual(['Task #10']);
    expect(list.at(-1)).toBe('Task #10');

    // Empty and invalid prompts are ignored.
    expect(appendInputHistory(['Keep'], '   ')).toEqual(['Keep']);
    expect(appendInputHistory(['Keep'], 'a\0b')).toEqual(['Keep']);
  });

  it('cycles through history with Up/Down while preserving an unsaved draft and ignoring active selections', () => {
    const history = new ComposerHistory(['First prompt', 'Second prompt', 'Third prompt']);

    // Empty history does nothing.
    expect(new ComposerHistory().navigate('up', 'draft', 5, 5)).toEqual({ handled: false });
    // Down at draft does nothing.
    expect(history.navigate('down', 'wip draft', 9, 9)).toEqual({ handled: false });
    // Active text selection lets native Shift+Arrow selection run.
    expect(history.navigate('up', 'wip draft', 0, 3)).toEqual({ handled: false });

    history.onInput('wip draft');

    const up1 = history.navigate('up', 'wip draft', 9, 9);
    expect(up1).toEqual({ handled: true, changed: true, value: 'Third prompt', cursor: 12 });

    const up2 = history.navigate('up', 'Third prompt', 12, 12);
    expect(up2).toEqual({ handled: true, changed: true, value: 'Second prompt', cursor: 13 });

    const up3 = history.navigate('up', 'Second prompt', 13, 13);
    expect(up3).toEqual({ handled: true, changed: true, value: 'First prompt', cursor: 12 });

    // Clamps cleanly at the oldest entry without jumping cursor while chaining.
    const upTop = history.navigate('up', 'First prompt', 12, 12);
    expect(upTop).toEqual({ handled: true, changed: false });

    const down1 = history.navigate('down', 'First prompt', 12, 12);
    expect(down1).toEqual({ handled: true, changed: true, value: 'Second prompt', cursor: 13 });

    const down2 = history.navigate('down', 'Second prompt', 13, 13);
    expect(down2).toEqual({ handled: true, changed: true, value: 'Third prompt', cursor: 12 });

    const downDraft = history.navigate('down', 'Third prompt', 12, 12);
    expect(downDraft).toEqual({ handled: true, changed: true, value: 'wip draft', cursor: 9 });

    // Once back at draft, another Down is ignored.
    expect(history.navigate('down', 'wip draft', 9, 9)).toEqual({ handled: false });
  });

  it('steps smoothly across multi-line history entries when chaining, and respects line boundaries when editing', () => {
    const todoPrompt = 'Propose edits that implement the TODO comment at greet.js:2:\n\n// TODO: greet by name';
    const history = new ComposerHistory(['Initial setup', todoPrompt, 'Quick fix']);

    // Consecutive Up presses step right past the 3-line TODO prompt without getting trapped on line 3.
    const step1 = history.navigate('up', '', 0, 0);
    expect(step1).toEqual({ handled: true, changed: true, value: 'Quick fix', cursor: 'Quick fix'.length });

    const step2 = history.navigate('up', 'Quick fix', 9, 9);
    expect(step2).toEqual({ handled: true, changed: true, value: todoPrompt, cursor: todoPrompt.length });

    const step3 = history.navigate('up', todoPrompt, todoPrompt.length, todoPrompt.length);
    expect(step3).toEqual({ handled: true, changed: true, value: 'Initial setup', cursor: 'Initial setup'.length });

    // Step back down onto the multi-line TODO prompt, then move cursor manually (breaking the chain).
    const backToTodo = history.navigate('down', 'Initial setup', 13, 13);
    expect(backToTodo).toEqual({ handled: true, changed: true, value: todoPrompt, cursor: todoPrompt.length });

    history.breakChain();
    // Cursor on line 3: Up lets native textarea move cursor up to line 2; Down at last line advances to newer history.
    expect(history.navigate('up', todoPrompt, todoPrompt.length, todoPrompt.length)).toEqual({ handled: false });
    // Cursor on line 1 (offset 5): Down lets native textarea move cursor down to line 2; Up navigates to older history.
    expect(history.navigate('down', todoPrompt, 5, 5)).toEqual({ handled: false });
    expect(history.navigate('up', todoPrompt, 5, 5)).toEqual({
      handled: true,
      changed: true,
      value: 'Initial setup',
      cursor: 'Initial setup'.length,
    });
  });

  it('preserves multi-line pre-filled TODO drafts, temporary session edits, clear-to-reset, and background state sync', () => {
    const history = new ComposerHistory(['Task A', 'Task B']);

    // Pre-filled multi-line TODO draft allows normal line navigation before entering history on line 1.
    const prefilled = 'Line 1\nLine 2';
    history.setDraft(prefilled);
    expect(history.navigate('up', prefilled, prefilled.length, prefilled.length)).toEqual({ handled: false });
    expect(history.navigate('up', prefilled, 2, 2)).toEqual({ handled: true, changed: true, value: 'Task B', cursor: 6 });

    // Edit recalled Task B, peek at Task A, and confirm both the edited Task B and the pre-filled draft survive.
    history.onInput('Task B (refined)');
    expect(history.items).toEqual(['Task A', 'Task B']);
    expect(history.navigate('up', 'Task B (refined)', 16, 16)).toEqual({ handled: true, changed: true, value: 'Task A', cursor: 6 });

    // Background state updates with unchanged history must not disturb active history browsing or temporary edits.
    history.syncEntries(['Task A', 'Task B']);
    expect(history.navigate('down', 'Task A', 6, 6)).toEqual({
      handled: true,
      changed: true,
      value: 'Task B (refined)',
      cursor: 16,
    });
    expect(history.navigate('down', 'Task B (refined)', 16, 16)).toEqual({
      handled: true,
      changed: true,
      value: prefilled,
      cursor: prefilled.length,
    });
    // Landing back on the multi-line draft restores normal internal line navigation.
    expect(history.navigate('up', prefilled, prefilled.length, prefilled.length)).toEqual({ handled: false });

    // Submitting resets draft/edits and records the prompt so immediate Up recalls it.
    history.recordSubmitted('Task B (refined)');
    expect(history.items).toEqual(['Task A', 'Task B', 'Task B (refined)']);
    expect(history.navigate('up', '', 0, 0)).toEqual({
      handled: true,
      changed: true,
      value: 'Task B (refined)',
      cursor: 16,
    });

    // Clearing a recalled entry to empty when starting from an empty draft resets to the end of history.
    history.onInput('');
    expect(history.navigate('up', '', 0, 0)).toEqual({
      handled: true,
      changed: true,
      value: 'Task B (refined)',
      cursor: 16,
    });
  });
});
