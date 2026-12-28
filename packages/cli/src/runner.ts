import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import Anthropic from '@anthropic-ai/sdk';
import {
  AcpReadinessCheck,
  DataDirectoryWatcher,
  PlanStore,
  RunStore,
  TaskStore,
  WardenError,
  acceptPersistedCandidate,
  checkedOut,
  commentOnPersistedCandidate,
  dataDirectory,
  editsFilePath,
  executeCandidateTurn,
  extractCommentSnippet,
  flushPersistedQueuedComments,
  previewEdits,
  readEditList,
  readPlanFileContent,
  rejectPersistedCandidate,
  resolveCandidateSelector,
  resolveInRoot,
  resolveMultiRunLabels,
  stopPersistedTask,
} from '@warden/engine';
import type { CandidatePhase, EditPreview, PersistedCandidateState, PersistedTaskRun, ReviewCommentInput } from '@warden/engine';
import { findTodos, formatPlanStepPrompt, isPlanPath, normalizePlanStepKey, parsePlanDocument } from '@warden/shared';
import type { Task, TodoComment } from '@warden/shared';
import { formatUsage, parseCliArgs, type ParsedCliArgs } from './args.js';
import { loadCliConfig, resolveAcpProfile, type CliConfig, type LoadCliConfigOptions } from './config.js';
import { formatSubmissionDiffs, formatSubmissionOverview, formatSubmissionReview } from './diff.js';
import { resolvePager, writeThroughPager } from './pager.js';
import { runRpcCommand } from './rpc.js';

declare const __WARDEN_VERSION__: string | undefined;
export const CLI_VERSION = typeof __WARDEN_VERSION__ === 'string' ? __WARDEN_VERSION__ : 'development';

export interface CliIo {
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
  isTTY?: boolean;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  client?: () => Anthropic;
  /** Arguments passed to `process.execPath` to invoke this CLI entrypoint as a detached background worker. */
  entryArgs?: readonly string[];
}

const inProcessWorkers = new Map<string, { abort: AbortController; promise: Promise<unknown> }>();

function workerKey(directory: string, taskId: string, runId: string, token?: string): string {
  return `${directory}\0${taskId}\0${runId}\0${token ?? ''}`;
}

function isInProcessWorkerActive(directory: string, taskId: string, runId: string, token?: string): boolean {
  if (token) return inProcessWorkers.has(workerKey(directory, taskId, runId, token));
  const prefix = `${directory}\0${taskId}\0${runId}\0`;
  for (const key of inProcessWorkers.keys()) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

function abortInProcessWorkers(directory: string, taskId: string, runId?: string): void {
  const prefix = runId ? `${directory}\0${taskId}\0${runId}\0` : `${directory}\0${taskId}\0`;
  for (const [key, entry] of inProcessWorkers.entries()) {
    if (key.startsWith(prefix)) entry.abort.abort();
  }
}

/** Test helper: waits for any unawaited background turns started via programmatic `runCli` without `entryArgs`. */
export async function drainInProcessCliWorkers(): Promise<void> {
  const pending = [...inProcessWorkers.values()].map((item) => item.promise);
  await Promise.allSettled(pending);
}

const MAX_TODO_SCAN_BYTES = 1_000_000;
const SKIPPED_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'target', '.next', 'coverage']);

async function ensureFolder(folder: string): Promise<void> {
  const info = await stat(folder).catch(() => undefined);
  if (!info?.isDirectory()) throw new Error(`Folder does not exist or is not a directory: ${folder}`);
}

function resolveTaskByIdOrPrefix(tasks: readonly Task[], query: string): Task {
  const exact = tasks.find((task) => task.id === query);
  if (exact) return exact;
  const matches = tasks.filter((task) => task.id.startsWith(query));
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new Error(`Task ID prefix "${query}" is ambiguous (${matches.map((task) => task.id.slice(0, 8)).join(', ')}).`);
  }
  throw new Error(`Task "${query}" was not found.`);
}

export function deriveTitle(prompt: string, explicitTitle?: string): string {
  if (explicitTitle !== undefined) return explicitTitle.trim();
  const firstLine =
    prompt
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? prompt.trim();
  return firstLine.replace(/\s+/g, ' ').slice(0, 200);
}

export async function scanTodosInFolder(root: string, subpath?: string): Promise<Array<{ path: string; item: TodoComment }>> {
  const start = subpath ? await resolveInRoot(root, subpath, true) : { absolute: root, relative: '' };
  const info = await stat(start.absolute);
  const files: string[] = [];

  if (info.isFile()) {
    files.push(start.absolute);
  } else if (info.isDirectory()) {
    const stack = [start.absolute];
    while (stack.length > 0 && files.length < 2_000) {
      const current = stack.pop()!;
      const entries = (await readdir(current, { withFileTypes: true })).sort((a, b) => b.name.localeCompare(a.name));
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          if (!SKIPPED_DIRS.has(entry.name)) stack.push(full);
        } else if (entry.isFile()) {
          files.push(full);
        }
      }
    }
  }

  const results: Array<{ path: string; item: TodoComment }> = [];
  for (const file of files) {
    const fileInfo = await stat(file).catch(() => undefined);
    if (!fileInfo?.isFile() || fileInfo.size > MAX_TODO_SCAN_BYTES) continue;
    const content = await readFile(file, 'utf8').catch(() => undefined);
    if (!content || content.includes('\0')) continue;
    const relative = path.relative(root, file).split(path.sep).join('/');
    for (const item of findTodos(content)) {
      results.push({ path: relative, item });
    }
  }
  return results;
}

function parseTodoLocation(target: string): { filePart: string; lineNumber: number } {
  const colon = target.lastIndexOf(':');
  if (colon <= 0) throw new Error('Expected <file:line> (1-based line number), for example src/app.ts:42.');
  const filePart = target.slice(0, colon);
  const lineRaw = target.slice(colon + 1);
  if (!/^[1-9]\d*$/.test(lineRaw)) throw new Error(`Invalid 1-based line number in "${target}".`);
  return { filePart, lineNumber: Number(lineRaw) };
}

const openStores = (cwd: string, io: CliIo) => {
  const dir = dataDirectory(cwd, io.env ?? process.env);
  const tasks = new TaskStore(cwd, dir);
  const runs = new RunStore(cwd, dir);
  const plans = new PlanStore(cwd, dir);
  return { dir, tasks, runs, plans };
};

function summarizeRunPhase(task: Task, run: PersistedTaskRun | undefined): { phase: CandidatePhase | 'applied' | 'idle'; label: string; summary?: string } {
  if (task.status === 'applied') return { phase: 'applied', label: 'applied' };
  if (!run) return { phase: 'idle', label: 'inactive' };
  if (!run.multi) {
    const c = run.candidates[0]!;
    return {
      phase: c.phase,
      label: c.phase,
      ...(c.phase === 'review' ? { summary: c.submission?.summary } : c.detail ? { summary: c.detail } : {}),
    };
  }
  const total = run.candidates.length;
  const ready = run.candidates.filter((c) => c.phase === 'review');
  if (ready.length > 0) {
    return { phase: 'review', label: `review(${ready.length}/${total})`, ...(ready[0]!.submission?.summary ? { summary: ready[0]!.submission.summary } : {}) };
  }
  const running = run.candidates.filter((c) => c.phase === 'running');
  if (running.length > 0) return { phase: 'running', label: `running(${running.length}/${total})` };
  if (run.candidates.some((c) => c.phase === 'failed')) {
    const failed = run.candidates.find((c) => c.phase === 'failed');
    return { phase: 'failed', label: 'failed', ...(failed?.detail ? { summary: failed.detail } : {}) };
  }
  if (run.candidates.some((c) => c.phase === 'no_submission')) {
    const noSub = run.candidates.find((c) => c.phase === 'no_submission');
    return { phase: 'no_submission', label: 'no_submission', ...(noSub?.detail ? { summary: noSub.detail } : {}) };
  }
  if (run.candidates.some((c) => c.phase === 'rejected')) return { phase: 'rejected', label: 'rejected' };
  if (run.candidates.some((c) => c.phase === 'stopped')) return { phase: 'stopped', label: 'stopped' };
  return { phase: 'idle', label: 'inactive' };
}

async function loadTasksWithRuns(tasksStore: TaskStore, runsStore: RunStore) {
  const { tasks } = await tasksStore.load();
  const runsById = new Map<string, PersistedTaskRun>();
  await Promise.all(
    tasks.map(async (task) => {
      if (task.status !== 'open') return;
      const run = await runsStore
        .loadReconciled(task.id, (runId, token) => isInProcessWorkerActive(tasksStore.directory, task.id, runId, token))
        .catch(() => undefined);
      if (run) runsById.set(task.id, run);
    }),
  );
  return { tasks, runsById };
}

function resolveDefaultTask(
  tasks: readonly Task[],
  runsById: ReadonlyMap<string, PersistedTaskRun>,
  currentBranch: string | null,
  query: string | undefined,
  mode: 'review' | 'running' | 'diff',
): Task {
  if (query) return resolveTaskByIdOrPrefix(tasks, query);
  const onCurrent = tasks.filter((t) => t.status === 'open' && (t.branch === null || t.branch === currentBranch));
  if (mode === 'review') {
    const ready = onCurrent.filter((t) => runsById.get(t.id)?.candidates.some((c) => c.phase === 'review'));
    if (ready.length === 1) return ready[0]!;
    if (ready.length > 1) {
      throw new Error(`Multiple tasks are ready for review (${ready.map((t) => t.id.slice(0, 8)).join(', ')}). Specify <task-id>.`);
    }
    throw new Error('No submitted edits are waiting for review on the current branch.');
  }
  if (mode === 'running') {
    const running = onCurrent.filter((t) => runsById.get(t.id)?.candidates.some((c) => c.phase === 'running'));
    if (running.length === 1) return running[0]!;
    if (running.length > 1) {
      throw new Error(`Multiple tasks are running (${running.map((t) => t.id.slice(0, 8)).join(', ')}). Specify <task-id>.`);
    }
    throw new Error('No running tasks found on the current branch.');
  }
  const ready = onCurrent.filter((t) => runsById.get(t.id)?.candidates.some((c) => c.phase === 'review'));
  if (ready.length === 1) return ready[0]!;
  if (onCurrent.length === 1) return onCurrent[0]!;
  if (onCurrent.length === 0) throw new Error('No open tasks on the current branch.');
  throw new Error(`Multiple open tasks on the current branch (${onCurrent.map((t) => t.id.slice(0, 8)).join(', ')}). Specify <task-id>.`);
}

function normalizeEntryArgs(entryArgs: readonly string[], baseCwd: string): { args: string[]; spawnCwd: string } {
  if (entryArgs.length === 0) return { args: [], spawnCwd: os.homedir() };
  const resolved = [...entryArgs];
  const last = resolved[resolved.length - 1]!;
  if (!last.startsWith('-')) {
    const absScript = path.isAbsolute(last) ? last : path.resolve(baseCwd, last);
    resolved[resolved.length - 1] = absScript;
    return { args: resolved, spawnCwd: path.dirname(absScript) };
  }
  return { args: resolved, spawnCwd: os.homedir() };
}

async function dispatchCandidateWorkers(
  args: ParsedCliArgs,
  config: CliConfig,
  io: CliIo,
  stores: ReturnType<typeof openStores>,
  taskId: string,
  slots: ReadonlyArray<{ runId: string; token: string }>,
): Promise<Array<Awaited<ReturnType<typeof executeCandidateTurn>>> | 'detached'> {
  if (!args.wait) {
    const baseCwd = io.cwd ?? process.cwd();
    for (const slot of slots) {
      if (io.entryArgs && !io.client) {
        const { args: workerEntryArgs, spawnCwd } = normalizeEntryArgs(io.entryArgs, baseCwd);
        const child = spawn(
          process.execPath,
          [
            ...workerEntryArgs,
            '__worker',
            '--cwd',
            args.cwd,
            ...(args.configPath ? ['--config', args.configPath] : []),
            '--task',
            taskId,
            '--run',
            slot.runId,
            '--token',
            slot.token,
          ],
          {
            // Never spawn Node in the target project folder (`args.cwd`) so relative/bare loader
            // hooks cannot resolve modules from an untrusted repository's `node_modules`.
            cwd: spawnCwd,
            env: io.env ?? process.env,
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
          },
        );
        try {
          await new Promise<void>((resolve, reject) => {
            child.once('spawn', () => resolve());
            child.once('error', (err) => reject(err));
          });
        } catch (error) {
          const errMsg = error instanceof Error ? error.message : String(error);
          await stores.runs
            .changeIfExists(taskId, (run) => {
              const cand = run.candidates.find((c) => c.runId === slot.runId);
              if (!cand || cand.worker?.token !== slot.token) return { save: false, value: false };
              cand.phase = 'failed';
              cand.worker = undefined;
              cand.pendingRevision = undefined;
              cand.detail = `Failed to spawn background worker: ${errMsg}`;
              cand.updatedAt = new Date().toISOString();
              return { save: true, value: true };
            })
            .catch(() => undefined);
          throw error;
        }
        child.on('error', () => {});
        child.unref();
        const childPid = child.pid;
        if (typeof childPid === 'number' && childPid > 0) {
          await stores.runs.changeIfExists(taskId, (run) => {
            const cand = run.candidates.find((c) => c.runId === slot.runId);
            if (!cand || cand.worker?.token !== slot.token || !cand.worker.spawning) {
              return { save: false, value: false };
            }
            cand.worker = { pid: childPid, startedAt: cand.worker.startedAt, token: slot.token, detached: true };
            cand.updatedAt = new Date().toISOString();
            return { save: true, value: true };
          });
        }
      } else {
        const abort = new AbortController();
        const key = workerKey(stores.dir, taskId, slot.runId, slot.token);
        const promise = executeCandidateTurn({
          folder: args.cwd,
          taskId,
          runId: slot.runId,
          token: slot.token,
          tasks: stores.tasks,
          runs: stores.runs,
          plans: stores.plans,
          resolveProfile: (profileId) => resolveAcpProfile(config, profileId),
          allowedTools: () => config.allowedTools,
          client: io.client ?? (() => new Anthropic()),
          signal: abort.signal,
        }).finally(() => {
          inProcessWorkers.delete(key);
        });
        inProcessWorkers.set(key, { abort, promise });
      }
    }
    return 'detached';
  }

  const slotControllers = slots.map(() => new AbortController());
  let interrupted = false;
  const onSignal = () => {
    interrupted = true;
    for (const ctrl of slotControllers) ctrl.abort('stopped');
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    const outcomes = await Promise.all(
      slots.map((slot, index) => {
        const ctrl = slotControllers[index]!;
        const key = workerKey(stores.dir, taskId, slot.runId, slot.token);
        const promise = executeCandidateTurn({
          folder: args.cwd,
          taskId,
          runId: slot.runId,
          token: slot.token,
          tasks: stores.tasks,
          runs: stores.runs,
          plans: stores.plans,
          resolveProfile: (profileId) => resolveAcpProfile(config, profileId),
          allowedTools: () => config.allowedTools,
          client: io.client ?? (() => new Anthropic()),
          signal: ctrl.signal,
          onMcpUnconnected: (_binding, label) => {
            io.stderr.write(`Warning: agent "${label}" has not connected to Warden's MCP edit tools, so it may be unable to propose edits.\n`);
          },
        }).finally(() => {
          inProcessWorkers.delete(key);
        });
        inProcessWorkers.set(key, { abort: ctrl, promise });
        return promise;
      }),
    );
    if (interrupted) {
      await stopPersistedTask(stores.runs, taskId);
    }
    return outcomes;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

async function runWorkerCommand(
  args: ParsedCliArgs,
  configOpts: LoadCliConfigOptions,
  taskId: string,
  runId: string,
  token: string,
  io: CliIo,
): Promise<number> {
  await ensureFolder(args.cwd);
  const config = await loadCliConfig(configOpts);
  const stores = openStores(args.cwd, io);
  const abort = new AbortController();
  const onSignal = () => abort.abort('stopped');
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    const outcome = await executeCandidateTurn({
      folder: args.cwd,
      taskId,
      runId,
      token,
      tasks: stores.tasks,
      runs: stores.runs,
      plans: stores.plans,
      resolveProfile: (profileId) => resolveAcpProfile(config, profileId),
      allowedTools: () => config.allowedTools,
      client: io.client ?? (() => new Anthropic()),
      signal: abort.signal,
    });
    return outcome.outcome === 'review' ? 0 : 1;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

async function runCheckCommand(args: ParsedCliArgs, configOpts: LoadCliConfigOptions, io: CliIo): Promise<number> {
  await ensureFolder(args.cwd);
  const config = await loadCliConfig(configOpts);
  const channel = args.channel ?? config.channel;

  if (channel === 'anthropic') {
    const model = args.model ?? config.anthropicModel;
    const hasApiKey = Boolean((io.env ?? process.env).ANTHROPIC_API_KEY?.trim());
    if (args.json) {
      io.stdout.write(`${JSON.stringify({ status: 'ready', channel: 'anthropic', model, source: config.source, hasApiKey }, null, 2)}\n`);
    } else {
      io.stdout.write(
        `Channel: anthropic\nModel: ${model}\nConfig: ${config.source}\nANTHROPIC_API_KEY: ${hasApiKey ? 'set' : 'not set (using SDK login if configured)'}\n`,
      );
    }
    return 0;
  }

  const profile = resolveAcpProfile(config, args.profileId);
  const check = new AcpReadinessCheck(() => {});
  try {
    await check.check(profile, args.cwd);
    const readiness = check.snapshot();
    if (args.json) {
      io.stdout.write(`${JSON.stringify({ ...readiness, channel: 'acp', profileId: profile.id, source: config.source }, null, 2)}\n`);
    } else if (readiness.status === 'ready') {
      io.stdout.write(`Ready: ACP profile "${profile.label}" (${profile.id}) connected.\nConfig: ${config.source}\n`);
    } else if (readiness.status === 'authentication_required') {
      const methods = readiness.authMethods?.map((method) => method.id).join(', ') || 'external sign-in';
      io.stderr.write(`Authentication required for "${profile.label}" (${methods}). Sign in with the agent's CLI and retry.\n`);
    } else {
      io.stderr.write(`ACP check failed for "${profile.label}": ${readiness.message ?? 'Unknown error.'}\n`);
    }
    return readiness.status === 'ready' ? 0 : 1;
  } finally {
    await check.close().catch(() => undefined);
  }
}

async function runListCommand(args: ParsedCliArgs, io: CliIo): Promise<number> {
  await ensureFolder(args.cwd);
  const stores = openStores(args.cwd, io);
  const [{ tasks, runsById }, current] = await Promise.all([loadTasksWithRuns(stores.tasks, stores.runs), checkedOut(args.cwd)]);
  if (args.json) {
    const enriched = tasks.map((task) => {
      const run = runsById.get(task.id);
      const summary = summarizeRunPhase(task, run);
      return {
        ...task,
        phase: summary.phase,
        ...(summary.summary ? { summary: summary.summary } : {}),
        ...(run?.multi ? { multi: true } : {}),
        ...(run
          ? {
              candidates: run.candidates.map((cand) => ({
                runId: cand.runId,
                label: cand.label,
                agentLabel: cand.agentLabel,
                phase: cand.phase,
                ...(cand.submission ? { summary: cand.submission.summary } : cand.detail ? { detail: cand.detail } : {}),
                queuedComments: cand.queuedComments.length,
              })),
            }
          : {}),
      };
    });
    io.stdout.write(`${JSON.stringify({ folder: args.cwd, branch: current.branch, tasks: enriched }, null, 2)}\n`);
    return 0;
  }
  if (tasks.length === 0) {
    io.stdout.write(`No tasks saved for ${args.cwd}${current.branch ? ` (branch: ${current.branch})` : ''}.\n`);
    return 0;
  }
  for (const task of tasks) {
    const shortId = task.id.slice(0, 8);
    const run = runsById.get(task.id);
    const { label } = summarizeRunPhase(task, run);
    const branchLabel = task.branch ? `[${task.branch}]` : '[no-branch]';
    const agentLabel = run?.multi ? `${run.candidates.length}x multi` : task.agent.kind === 'anthropic' ? `anthropic:${task.agent.model}` : 'acp';
    io.stdout.write(`${shortId}  ${label.padEnd(13)}  ${branchLabel}  (${agentLabel})  ${task.title}\n`);
  }
  return 0;
}

async function runDiffCommand(args: ParsedCliArgs, taskIdQuery: string | undefined, runSelector: string | undefined, io: CliIo): Promise<number> {
  await ensureFolder(args.cwd);
  const stores = openStores(args.cwd, io);
  const [{ tasks, runsById }, current] = await Promise.all([loadTasksWithRuns(stores.tasks, stores.runs), checkedOut(args.cwd)]);
  const task = resolveDefaultTask(tasks, runsById, current.branch, taskIdQuery, 'diff');
  const run = runsById.get(task.id);
  const planFile = stores.plans.filePath(task.branch);

  // On an interactive terminal the review goes through delta when it is installed: side by side,
  // highlighted, with n and N stepping between files and hunks. delta colors the text, so it gets
  // none of ours; if it does not end well, the review is printed here with Warden's own colors.
  const env = io.env ?? process.env;
  const pager = resolvePager({
    isTTY: Boolean(io.isTTY),
    color: args.color,
    json: args.json,
    env,
    platform: io.platform ?? process.platform,
    columns: (io.stdout as Partial<NodeJS.WriteStream>).columns,
    home: io.homeDir ?? os.homedir(),
    folder: args.cwd,
  });
  const printReview = async (render: (color: boolean) => string): Promise<void> => {
    if (pager && (await writeThroughPager(render(false), pager, io.stdout, io.stderr))) return;
    io.stdout.write(render(args.color));
  };

  if (task.status === 'applied') {
    if (args.json) {
      io.stdout.write(`${JSON.stringify({ taskId: task.id, title: task.title, branch: task.branch, phase: 'applied' }, null, 2)}\n`);
    } else {
      io.stdout.write(`Task ${task.id.slice(0, 8)}: ${task.title} — applied.\n`);
    }
    return 0;
  }

  if (!run) {
    const list = await readEditList(editsFilePath(stores.dir, task.id, false, 'run-1')).catch(() => undefined);
    if (!list || list.records.length === 0) {
      if (args.json) {
        io.stdout.write(`${JSON.stringify({ taskId: task.id, title: task.title, branch: task.branch, phase: 'idle', files: [] }, null, 2)}\n`);
      } else {
        io.stdout.write(`Task ${task.id.slice(0, 8)}: ${task.title} — inactive (no saved submission).\n`);
      }
      return 0;
    }
    const preview = await previewEdits(args.cwd, list, { planFile });
    if (args.json) {
      io.stdout.write(
        `${JSON.stringify(
          {
            taskId: task.id,
            title: task.title,
            branch: task.branch,
            multi: false,
            candidates: [
              {
                runId: 'run-1',
                label: '#1',
                agentLabel: task.agent.kind === 'anthropic' ? `Anthropic · ${task.agent.model}` : 'ACP',
                phase: 'idle',
                queuedComments: 0,
                failures: preview.failures,
                files: preview.files.map((f) => ({
                  path: f.path,
                  create: f.original === undefined,
                  original: f.original,
                  proposed: f.proposed,
                })),
              },
            ],
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }
    await printReview((color) => `${formatSubmissionReview(preview, { summary: '' }, { color, branch: task.branch })}\n`);
    return 0;
  }

  const candidatesToShow: PersistedCandidateState[] = runSelector ? [resolveCandidateSelector(run.candidates, runSelector, false)] : run.candidates;

  if (args.json) {
    const items = await Promise.all(
      candidatesToShow.map(async (cand) => {
        const list = await readEditList(editsFilePath(stores.dir, task.id, run.multi, cand.runId)).catch(() => undefined);
        const preview = list && list.records.length > 0 ? await previewEdits(args.cwd, list, { planFile }) : { files: [], failures: [] };
        return {
          runId: cand.runId,
          label: cand.label,
          agentLabel: cand.agentLabel,
          phase: cand.phase,
          ...(cand.submission ? { summary: cand.submission.summary, submittedAt: cand.submission.submittedAt } : {}),
          ...(cand.detail ? { detail: cand.detail } : {}),
          queuedComments: cand.queuedComments.length,
          failures: preview.failures,
          files: preview.files.map((f) => ({
            path: f.path,
            create: f.original === undefined,
            original: f.original,
            proposed: f.proposed,
          })),
        };
      }),
    );
    io.stdout.write(`${JSON.stringify({ taskId: task.id, title: task.title, branch: task.branch, multi: run.multi, candidates: items }, null, 2)}\n`);
    return 0;
  }

  const reviews: Array<{ prefix: string; summary: string; preview: EditPreview }> = [];
  const statuses: string[] = [];
  for (const cand of candidatesToShow) {
    const prefix = run.multi ? `[${cand.runId}: ${cand.label} (${cand.agentLabel})]` : '';
    if (cand.phase === 'review') {
      const list = await readEditList(editsFilePath(stores.dir, task.id, run.multi, cand.runId)).catch(() => undefined);
      const preview = list && list.records.length > 0 ? await previewEdits(args.cwd, list, { planFile }) : { files: [], failures: [] };
      reviews.push({ prefix, summary: cand.submission?.summary ?? '', preview });
    } else if (cand.phase === 'running') {
      const list = await readEditList(editsFilePath(stores.dir, task.id, run.multi, cand.runId)).catch(() => undefined);
      const count = list?.records.length ?? 0;
      statuses.push(`${prefix}${prefix ? ' ' : ''}Running (${count} ${count === 1 ? 'edit' : 'edits'} proposed so far)\n`);
    } else {
      statuses.push(`${prefix}${prefix ? ' ' : ''}${cand.phase}${cand.detail ? `: ${cand.detail}` : ''}\n`);
    }
  }

  // Everything written in prose comes first and every diff after it: once a diff renderer has
  // read a hunk, it takes a later line that starts with a space, `+` or `-` for part of that hunk.
  // Among the diffs, a candidate is announced by its bracketed label alone.
  const render = (color: boolean): string => {
    let text = `Task ${task.id.slice(0, 8)}: ${task.title}${task.branch ? ` [${task.branch}]` : ''}\n`;
    for (const review of reviews) {
      if (review.prefix) text += `\n${review.prefix}\n`;
      text += `${formatSubmissionOverview(review.preview, { summary: review.summary }, { color, branch: task.branch })}\n`;
    }
    if (statuses.length > 0 && reviews.some((review) => review.prefix)) text += '\n';
    text += statuses.join('');
    for (const review of reviews) {
      const diffs = formatSubmissionDiffs(review.preview, { color, branch: task.branch });
      if (!diffs) continue;
      text += reviews.length > 1 ? `\n${review.prefix}\n${diffs}\n` : `\n${diffs}\n`;
    }
    return text;
  };
  // A status line alone needs no pager.
  if (reviews.length > 0) await printReview(render);
  else io.stdout.write(render(args.color));
  return 0;
}

async function runAcceptCommand(
  args: ParsedCliArgs,
  configOpts: LoadCliConfigOptions,
  taskIdQuery: string | undefined,
  runSelector: string | undefined,
  io: CliIo,
): Promise<number> {
  await ensureFolder(args.cwd);
  const stores = openStores(args.cwd, io);
  const [{ tasks, runsById }, current] = await Promise.all([loadTasksWithRuns(stores.tasks, stores.runs), checkedOut(args.cwd)]);
  const task = resolveDefaultTask(tasks, runsById, current.branch, taskIdQuery, 'review');

  let cachedConfig: CliConfig | undefined;
  const ensureConfig = async () => {
    cachedConfig ??= await loadCliConfig(configOpts);
    return cachedConfig;
  };

  const outcome = await acceptPersistedCandidate({
    folder: args.cwd,
    taskId: task.id,
    runSelector,
    spawning: !args.wait && Boolean(io.entryArgs && !io.client),
    validateRevisionTarget: async (cand) => {
      const cfg = await ensureConfig();
      if (cand.target.kind === 'acp') {
        resolveAcpProfile(cfg, cand.target.profileId ?? args.profileId);
      }
    },
    tasks: stores.tasks,
    runs: stores.runs,
    plans: stores.plans,
  });

  if (outcome.applied) {
    abortInProcessWorkers(stores.dir, task.id);
    if (args.json) {
      io.stdout.write(`${JSON.stringify({ applied: true, taskId: task.id, runId: outcome.runId, label: outcome.label, files: outcome.files }, null, 2)}\n`);
    } else {
      const count = outcome.files.length;
      io.stdout.write(`Applied (${count} ${count === 1 ? 'file' : 'files'} written).\n`);
    }
    return 0;
  }

  const config = await ensureConfig();
  const lines = outcome.failures.map((row) => `Edit #${row.id} cannot be applied: ${row.reason}`).join('; ');
  const dispatched = await dispatchCandidateWorkers(args, config, io, stores, task.id, [{ runId: outcome.runId, token: outcome.token }]);

  if (args.json) {
    const refreshed = await stores.runs.load(task.id).catch(() => undefined);
    const cand = refreshed?.candidates.find((c) => c.runId === outcome.runId);
    io.stdout.write(
      `${JSON.stringify(
        {
          applied: false,
          taskId: task.id,
          runId: outcome.runId,
          failures: outcome.failures,
          revisionStatus: dispatched === 'detached' ? 'running' : (cand?.phase ?? 'failed'),
          ...(cand?.submission ? { summary: cand.submission.summary } : {}),
        },
        null,
        2,
      )}\n`,
    );
  } else if (dispatched === 'detached') {
    io.stderr.write(`Nothing was applied (${lines}). Started background revision for task ${task.id.slice(0, 8)}.\n`);
  } else {
    const result = dispatched[0];
    if (result?.outcome === 'review') {
      io.stderr.write(`Nothing was applied (${lines}). Repaired submission is now ready for review: ${result.submission.summary}\n`);
    } else {
      io.stderr.write(`Nothing was applied (${lines}). Revision did not produce a new submission.\n`);
    }
  }
  return 1;
}

async function runRejectCommand(args: ParsedCliArgs, taskIdQuery: string | undefined, runSelector: string | undefined, io: CliIo): Promise<number> {
  await ensureFolder(args.cwd);
  const stores = openStores(args.cwd, io);
  const [{ tasks, runsById }, current] = await Promise.all([loadTasksWithRuns(stores.tasks, stores.runs), checkedOut(args.cwd)]);
  const task = resolveDefaultTask(tasks, runsById, current.branch, taskIdQuery, 'review');

  const outcome = await rejectPersistedCandidate({
    folder: args.cwd,
    taskId: task.id,
    runSelector,
    tasks: stores.tasks,
    runs: stores.runs,
  });
  abortInProcessWorkers(stores.dir, task.id, outcome.rejectedRunId);

  if (args.json) {
    io.stdout.write(`${JSON.stringify({ rejected: true, taskId: task.id, runId: outcome.rejectedRunId, taskDeleted: outcome.deleteTask }, null, 2)}\n`);
  } else if (outcome.deleteTask) {
    io.stdout.write(`Rejected task ${task.id.slice(0, 8)} — discarded; nothing was written to your files.\n`);
  } else {
    io.stdout.write(`Rejected candidate ${outcome.label} (${outcome.rejectedRunId}) on task ${task.id.slice(0, 8)}.\n`);
  }
  return 0;
}

async function waitForQueuedCommentResolution(
  stores: ReturnType<typeof openStores>,
  taskId: string,
  runId: string,
  commentId: string,
): Promise<PersistedCandidateState | undefined> {
  let interrupted = false;
  let wake = () => {};
  const onSignal = () => {
    interrupted = true;
    wake();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  const watcher = new DataDirectoryWatcher(stores.dir, () => wake(), 25);
  await watcher.start();
  try {
    for (;;) {
      const run = await stores.runs.loadReconciled(taskId, (rid, tok) => isInProcessWorkerActive(stores.dir, taskId, rid, tok));
      const cand = run?.candidates.find((c) => c.runId === runId);
      if (!cand) return undefined;
      const stillQueued = cand.queuedComments.some((item) => item.id === commentId);
      if (!stillQueued && cand.phase !== 'running') {
        return cand;
      }
      if (interrupted) {
        await stopPersistedTask(stores.runs, taskId, runId);
        abortInProcessWorkers(stores.dir, taskId, runId);
        const afterStop = await stores.runs.load(taskId);
        return afterStop?.candidates.find((c) => c.runId === runId);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 100);
        timer.unref?.();
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  } finally {
    watcher.close();
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

async function runCommentCommand(
  args: ParsedCliArgs,
  configOpts: LoadCliConfigOptions,
  cmd: Extract<ParsedCliArgs['command'], { kind: 'comment' }>,
  io: CliIo,
): Promise<number> {
  await ensureFolder(args.cwd);
  const config = await loadCliConfig(configOpts);
  const stores = openStores(args.cwd, io);
  const { tasks, runsById } = await loadTasksWithRuns(stores.tasks, stores.runs);
  const task = resolveTaskByIdOrPrefix(tasks, cmd.taskId);
  const run = runsById.get(task.id);
  if (!run) throw new Error(`Task ${task.id.slice(0, 8)} has no active or waiting submission to comment on.`);

  let commentPayload: ReviewCommentInput | string = cmd.body;
  if (cmd.file) {
    const targetCand = resolveCandidateSelector(run.candidates, cmd.runSelector, false);
    const side = cmd.side ?? 'proposed';
    const startLine = cmd.startLine ?? 1;
    const endLine = cmd.endLine ?? startLine;
    const planFile = stores.plans.filePath(task.branch);
    let relativePath: string;
    let sourceText = '';
    if (isPlanPath(cmd.file)) {
      relativePath = 'warden:plan.md';
      if (side === 'proposed') {
        const list = await readEditList(editsFilePath(stores.dir, task.id, run.multi, targetCand.runId)).catch(() => undefined);
        const preview = list ? await previewEdits(args.cwd, list, { planFile }).catch(() => undefined) : undefined;
        sourceText = preview?.files.find((f) => isPlanPath(f.path))?.proposed ?? '';
      } else {
        sourceText = (await readPlanFileContent(planFile).catch(() => undefined)) ?? '';
      }
    } else {
      const resolved = await resolveInRoot(args.cwd, cmd.file);
      relativePath = resolved.relative;
      if (side === 'proposed') {
        const list = await readEditList(editsFilePath(stores.dir, task.id, run.multi, targetCand.runId)).catch(() => undefined);
        const preview = list ? await previewEdits(args.cwd, list, { planFile }).catch(() => undefined) : undefined;
        sourceText = preview?.files.find((f) => f.path === relativePath)?.proposed ?? '';
      } else {
        sourceText = await readFile(resolved.absolute, 'utf8').catch(() => '');
      }
    }
    commentPayload = {
      id: randomUUID(),
      path: relativePath,
      startLine,
      endLine,
      side,
      snippet: extractCommentSnippet(sourceText, startLine, endLine),
      body: cmd.body,
    };
  }

  const outcome = await commentOnPersistedCandidate({
    folder: args.cwd,
    taskId: task.id,
    runSelector: cmd.runSelector,
    comment: commentPayload,
    spawning: !args.wait && Boolean(io.entryArgs && !io.client),
    isLocallyActive: (rid, tok) => isInProcessWorkerActive(stores.dir, task.id, rid, tok),
    validateRevisionTarget: (cand) => {
      if (cand.target.kind === 'acp') {
        resolveAcpProfile(config, cand.target.profileId ?? args.profileId);
      }
    },
    tasks: stores.tasks,
    runs: stores.runs,
  });

  if (outcome.status === 'queued') {
    if (!args.wait) {
      if (args.json) {
        io.stdout.write(
          `${JSON.stringify({ status: 'queued', taskId: task.id, runId: outcome.runId, commentId: outcome.commentId, queuedCount: outcome.queuedCount }, null, 2)}\n`,
        );
      } else {
        io.stdout.write(`Queued comment on running task ${task.id.slice(0, 8)} (${outcome.label}).\n`);
      }
      return 0;
    }

    let settled = await waitForQueuedCommentResolution(stores, task.id, outcome.runId, outcome.commentId);
    // If the prior turn stopped at review without flushing (e.g. off-branch), flush now on-branch.
    if (settled?.phase === 'review' && settled.queuedComments.length > 0) {
      const flushed = await flushPersistedQueuedComments({
        folder: args.cwd,
        tasks: stores.tasks,
        runs: stores.runs,
        taskId: task.id,
        spawning: false,
      });
      const targetFlush = flushed.find((f) => f.runId === outcome.runId);
      if (targetFlush) {
        await dispatchCandidateWorkers(args, config, io, stores, task.id, [{ runId: targetFlush.runId, token: targetFlush.token }]);
        const latestRun = await stores.runs.load(task.id);
        settled = latestRun?.candidates.find((c) => c.runId === outcome.runId);
      }
    }
    if (settled?.phase === 'review' && settled.submission) {
      if (args.json) {
        io.stdout.write(
          `${JSON.stringify(
            {
              status: 'review',
              taskId: task.id,
              runId: outcome.runId,
              label: outcome.label,
              summary: settled.submission.summary,
            },
            null,
            2,
          )}\n`,
        );
      } else {
        const planFile = stores.plans.filePath(task.branch);
        const list = await readEditList(editsFilePath(stores.dir, task.id, run.multi, outcome.runId)).catch(() => undefined);
        const preview = list ? await previewEdits(args.cwd, list, { planFile }) : { files: [], failures: [] };
        io.stdout.write(
          `Task ${task.id.slice(0, 8)}: ${(await stores.tasks.task(task.id)).title}\n${formatSubmissionReview(preview, settled.submission, { color: args.color, branch: task.branch })}\n`,
        );
      }
      return 0;
    }
    const failPhase = settled?.phase ?? 'failed';
    const failDetail = settled?.detail ?? 'The revision did not produce a submission.';
    if (args.json) {
      io.stdout.write(`${JSON.stringify({ status: failPhase, taskId: task.id, runId: outcome.runId, label: outcome.label, detail: failDetail }, null, 2)}\n`);
    } else if (failPhase === 'stopped') {
      io.stderr.write('Stopped. Nothing was written to your files.\n');
    } else {
      io.stderr.write(`Revision ${failPhase}: ${failDetail}\n`);
    }
    return 1;
  }

  const dispatched = await dispatchCandidateWorkers(args, config, io, stores, task.id, [{ runId: outcome.runId, token: outcome.token }]);
  if (dispatched === 'detached') {
    if (args.json) {
      io.stdout.write(`${JSON.stringify({ status: 'running', taskId: task.id, runId: outcome.runId, label: outcome.label }, null, 2)}\n`);
    } else {
      io.stdout.write(`Started revision for task ${task.id.slice(0, 8)} (${outcome.label}).\n`);
    }
    return 0;
  }

  const turnResult = dispatched[0]!;
  if (turnResult.outcome === 'review') {
    if (args.json) {
      io.stdout.write(
        `${JSON.stringify(
          {
            status: 'review',
            taskId: task.id,
            runId: outcome.runId,
            label: outcome.label,
            summary: turnResult.submission.summary,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      const planFile = stores.plans.filePath(task.branch);
      const list = await readEditList(editsFilePath(stores.dir, task.id, run.multi, outcome.runId)).catch(() => undefined);
      const preview = list ? await previewEdits(args.cwd, list, { planFile }) : { files: [], failures: [] };
      io.stdout.write(
        `Task ${task.id.slice(0, 8)}: ${(await stores.tasks.task(task.id)).title}\n${formatSubmissionReview(preview, turnResult.submission, { color: args.color, branch: task.branch })}\n`,
      );
    }
    return 0;
  }

  if (args.json) {
    io.stdout.write(
      `${JSON.stringify(
        {
          status: turnResult.outcome,
          taskId: task.id,
          runId: outcome.runId,
          label: outcome.label,
          ...(turnResult.outcome === 'failed' ? { error: turnResult.error } : turnResult.outcome === 'no_submission' ? { detail: turnResult.detail } : {}),
        },
        null,
        2,
      )}\n`,
    );
  }
  if (turnResult.outcome === 'failed') {
    io.stderr.write(`Revision failed: ${turnResult.error}\n`);
  } else if (turnResult.outcome === 'no_submission') {
    io.stderr.write(`No submission: ${turnResult.detail}\n`);
  } else {
    io.stderr.write('Stopped. Nothing was written to your files.\n');
  }
  return 1;
}

async function runStopCommand(args: ParsedCliArgs, taskIdQuery: string | undefined, runSelector: string | undefined, io: CliIo): Promise<number> {
  await ensureFolder(args.cwd);
  const stores = openStores(args.cwd, io);
  const [{ tasks, runsById }, current] = await Promise.all([loadTasksWithRuns(stores.tasks, stores.runs), checkedOut(args.cwd)]);
  const task = resolveDefaultTask(tasks, runsById, current.branch, taskIdQuery, 'running');

  const stopped = await stopPersistedTask(stores.runs, task.id, runSelector);
  for (const stoppedRunId of stopped.stoppedRuns) {
    abortInProcessWorkers(stores.dir, task.id, stoppedRunId);
  }

  if (args.json) {
    io.stdout.write(`${JSON.stringify({ stopped: true, taskId: task.id, stoppedRuns: stopped.stoppedRuns }, null, 2)}\n`);
  } else {
    io.stdout.write(`Stopped task ${task.id.slice(0, 8)} (${task.title}).\n`);
  }
  return 0;
}

async function runDeleteCommand(args: ParsedCliArgs, taskIdQuery: string, io: CliIo): Promise<number> {
  await ensureFolder(args.cwd);
  const stores = openStores(args.cwd, io);
  const { tasks } = await stores.tasks.load();
  const target = resolveTaskByIdOrPrefix(tasks, taskIdQuery);
  await stopPersistedTask(stores.runs, target.id).catch(() => undefined);
  abortInProcessWorkers(stores.dir, target.id);
  await stores.tasks.remove(target.id).catch((error) => {
    if (error instanceof WardenError && error.code === 'task_not_found') return;
    throw error;
  });
  await stores.runs.remove(target.id);
  if (args.json) {
    io.stdout.write(`${JSON.stringify({ deleted: true, taskId: target.id, title: target.title }, null, 2)}\n`);
  } else {
    io.stdout.write(`Deleted task ${target.id.slice(0, 8)} (${target.title}).\n`);
  }
  return 0;
}

async function runMoveBranchCommand(args: ParsedCliArgs, configOpts: LoadCliConfigOptions, taskIdQuery: string, io: CliIo): Promise<number> {
  await ensureFolder(args.cwd);
  const stores = openStores(args.cwd, io);
  const [{ tasks }, current] = await Promise.all([stores.tasks.load(), checkedOut(args.cwd)]);
  const target = resolveTaskByIdOrPrefix(tasks, taskIdQuery);
  await stores.tasks.setBranch(target.id, current.branch);

  let flushedRuns: string[] = [];
  const config = await loadCliConfig(configOpts).catch(() => undefined);
  if (config) {
    const spawning = !args.wait && Boolean(io.entryArgs && !io.client);
    const flushed = await flushPersistedQueuedComments({
      folder: args.cwd,
      tasks: stores.tasks,
      runs: stores.runs,
      taskId: target.id,
      spawning,
      canStart: (cand) => {
        if (cand.target.kind === 'anthropic') return true;
        try {
          resolveAcpProfile(config, cand.target.profileId ?? args.profileId);
          return true;
        } catch {
          return false;
        }
      },
    });
    if (flushed.length > 0) {
      flushedRuns = flushed.map((item) => item.runId);
      await dispatchCandidateWorkers(
        args,
        config,
        io,
        stores,
        target.id,
        flushed.map((item) => ({ runId: item.runId, token: item.token })),
      );
    }
  }

  if (args.json) {
    io.stdout.write(
      `${JSON.stringify(
        {
          moved: true,
          taskId: target.id,
          title: target.title,
          branch: current.branch,
          ...(flushedRuns.length > 0 ? { flushedRuns } : {}),
        },
        null,
        2,
      )}\n`,
    );
  } else {
    io.stdout.write(`Moved task ${target.id.slice(0, 8)} (${target.title}) to ${current.branch ? `branch "${current.branch}"` : 'no branch'}.\n`);
  }
  return 0;
}

async function runTodosCommand(args: ParsedCliArgs, subpath: string | undefined, io: CliIo): Promise<number> {
  await ensureFolder(args.cwd);
  const todos = await scanTodosInFolder(args.cwd, subpath);
  if (args.json) {
    io.stdout.write(
      `${JSON.stringify(
        todos.map(({ path: file, item }) => ({
          path: file,
          line: item.line + 1,
          marker: item.marker,
          text: item.text,
        })),
        null,
        2,
      )}\n`,
    );
    return 0;
  }
  if (todos.length === 0) {
    io.stdout.write('No TODO or FIXME comments found.\n');
    return 0;
  }
  for (const { path: file, item } of todos) {
    io.stdout.write(`${file}:${item.line + 1}  [${item.marker}]${item.text ? ` ${item.text}` : ''}\n`);
  }
  return 0;
}

async function startStatelessTask(
  args: ParsedCliArgs,
  configOpts: LoadCliConfigOptions,
  prompt: string,
  explicitTitle: string | undefined,
  io: CliIo,
  options: { kind?: 'task' | 'plan'; stepKey?: string; initialTitle?: string } = {},
): Promise<number> {
  await ensureFolder(args.cwd);
  const config = await loadCliConfig(configOpts);
  const stores = openStores(args.cwd, io);
  const current = await checkedOut(args.cwd);
  const nowIso = new Date().toISOString();
  const spawning = !args.wait && Boolean(io.entryArgs && !io.client);

  let candidates: PersistedCandidateState[];
  let taskAgent: Task['agent'];
  let displayAgent: string;

  if (args.multi) {
    if (config.multiRunAgents.length === 0) {
      const hint = config.source === 'defaults' ? '~/.config/warden/config.json (or warden.multiRunAgents in VS Code User settings)' : config.source;
      throw new Error(`No Multi-Run agents are configured. Add a "multiRunAgents" array to ${hint}.`);
    }
    const labels = resolveMultiRunLabels(config.multiRunAgents);
    candidates = config.multiRunAgents.map((slot, index) => {
      const runId = `run-${index + 1}`;
      const label = labels[index]!;
      const token = randomUUID();
      if (slot.agent === 'anthropic') {
        const model = slot.model ?? args.model ?? config.anthropicModel;
        return {
          runId,
          label,
          agentLabel: `Anthropic · ${model}`,
          ...(slot.prompt ? { promptNote: slot.prompt } : {}),
          target: { kind: 'anthropic', model },
          phase: 'running',
          updatedAt: nowIso,
          worker: { pid: process.pid, startedAt: nowIso, token, ...(spawning ? { spawning: true } : {}) },
          queuedComments: [],
        };
      }
      const profile = resolveAcpProfile(config, slot.agent);
      return {
        runId,
        label,
        agentLabel: profile.label,
        ...(slot.prompt ? { promptNote: slot.prompt } : {}),
        target: { kind: 'acp', profileId: profile.id },
        phase: 'running',
        updatedAt: nowIso,
        worker: { pid: process.pid, startedAt: nowIso, token, ...(spawning ? { spawning: true } : {}) },
        queuedComments: [],
      };
    });
    const allAnthropic = candidates.every((cand) => cand.target.kind === 'anthropic');
    taskAgent = allAnthropic ? { kind: 'anthropic', model: (candidates[0]!.target as { kind: 'anthropic'; model: string }).model } : { kind: 'acp' };
    displayAgent = `${candidates.length}× Multi-Run`;
  } else {
    const channel = args.channel ?? config.channel;
    const model = args.model ?? config.anthropicModel;
    const token = randomUUID();
    if (channel === 'anthropic') {
      taskAgent = { kind: 'anthropic', model };
      displayAgent = `anthropic:${model}`;
      candidates = [
        {
          runId: 'run-1',
          label: '#1',
          agentLabel: `Anthropic · ${model}`,
          target: { kind: 'anthropic', model },
          phase: 'running',
          updatedAt: nowIso,
          worker: { pid: process.pid, startedAt: nowIso, token, ...(spawning ? { spawning: true } : {}) },
          queuedComments: [],
        },
      ];
    } else {
      const profile = resolveAcpProfile(config, args.profileId);
      taskAgent = { kind: 'acp' };
      displayAgent = `acp:${profile.id}`;
      candidates = [
        {
          runId: 'run-1',
          label: profile.label,
          agentLabel: profile.label,
          target: { kind: 'acp', profileId: profile.id },
          phase: 'running',
          updatedAt: nowIso,
          worker: { pid: process.pid, startedAt: nowIso, token, ...(spawning ? { spawning: true } : {}) },
          queuedComments: [],
        },
      ];
    }
  }

  const title = deriveTitle(prompt, explicitTitle ?? options.initialTitle);
  const task = await stores.tasks.create({
    title,
    agent: taskAgent,
    branch: current.branch,
  });

  await stores.runs.create({
    schemaVersion: 1,
    taskId: task.id,
    prompt,
    kind: options.kind ?? 'task',
    ...(options.stepKey ? { stepKey: options.stepKey } : {}),
    multi: args.multi,
    ...(explicitTitle !== undefined ? { named: true, userRenamed: true } : {}),
    candidates,
  });

  const slots = candidates.map((cand) => ({ runId: cand.runId, token: cand.worker!.token }));
  const dispatched = await dispatchCandidateWorkers(args, config, io, stores, task.id, slots);

  if (dispatched === 'detached') {
    if (args.json) {
      io.stdout.write(
        `${JSON.stringify(
          {
            taskId: task.id,
            shortId: task.id.slice(0, 8),
            title: task.title,
            branch: task.branch,
            phase: 'running',
            multi: args.multi,
          },
          null,
          2,
        )}\n`,
      );
    } else {
      io.stdout.write(`Started task ${task.id.slice(0, 8)}: ${task.title} (${displayAgent})\n`);
    }
    return 0;
  }

  const latestTask = (await stores.tasks.task(task.id).catch(() => undefined)) ?? task;
  const planFile = stores.plans.filePath(latestTask.branch);
  const allOutcomes = dispatched.map((outcome, index) => ({ outcome, cand: candidates[index]! }));
  const readyOutcomes = allOutcomes.filter(
    (entry): entry is { outcome: Extract<(typeof dispatched)[number], { outcome: 'review' }>; cand: PersistedCandidateState } =>
      entry.outcome.outcome === 'review',
  );

  if (readyOutcomes.length > 0) {
    if (args.json) {
      io.stdout.write(
        `${JSON.stringify(
          {
            taskId: latestTask.id,
            shortId: latestTask.id.slice(0, 8),
            title: latestTask.title,
            branch: latestTask.branch,
            phase: 'review',
            multi: args.multi,
            candidates: allOutcomes.map((entry) => ({
              runId: entry.cand.runId,
              label: entry.cand.label,
              phase: entry.outcome.outcome,
              ...(entry.outcome.outcome === 'review'
                ? {
                    summary: entry.outcome.submission.summary,
                    files: [...new Set(entry.outcome.submission.records.map((r) => r.path))],
                  }
                : entry.outcome.outcome === 'failed'
                  ? { error: entry.outcome.error }
                  : entry.outcome.outcome === 'no_submission'
                    ? { detail: entry.outcome.detail }
                    : {}),
            })),
          },
          null,
          2,
        )}\n`,
      );
    } else {
      io.stdout.write(`Task ${latestTask.id.slice(0, 8)}: ${latestTask.title} (${displayAgent})\n`);
      for (const entry of readyOutcomes) {
        if (args.multi) {
          io.stdout.write(`\n[${entry.cand.runId}: ${entry.cand.label} (${entry.cand.agentLabel})]\n`);
        }
        const list = await readEditList(editsFilePath(stores.dir, latestTask.id, args.multi, entry.cand.runId)).catch(() => undefined);
        const preview = list ? await previewEdits(args.cwd, list, { planFile }) : { files: [], failures: [] };
        io.stdout.write(`${formatSubmissionReview(preview, entry.outcome.submission, { color: args.color, branch: latestTask.branch })}\n`);
      }
      if (args.multi) {
        for (const entry of allOutcomes) {
          if (entry.outcome.outcome === 'failed') {
            io.stderr.write(`[${entry.cand.label}] Candidate failed: ${entry.outcome.error}\n`);
          } else if (entry.outcome.outcome === 'no_submission') {
            io.stderr.write(`[${entry.cand.label}] No submission: ${entry.outcome.detail}\n`);
          }
        }
      }
    }
    return 0;
  }

  let sawStopped = false;
  for (let i = 0; i < dispatched.length; i++) {
    const out = dispatched[i]!;
    const cand = candidates[i]!;
    const prefix = args.multi ? `[${cand.label}] ` : '';
    if (out.outcome === 'failed') {
      io.stderr.write(`${prefix}Task failed: ${out.error}\n`);
    } else if (out.outcome === 'no_submission') {
      io.stderr.write(`${prefix}No submission: ${out.detail}\n`);
    } else if (out.outcome === 'stopped') {
      sawStopped = true;
    }
  }
  if (sawStopped) {
    io.stderr.write('Stopped. Nothing was written to your files.\n');
  }
  if (args.json) {
    const overallPhase = dispatched.some((o) => o.outcome === 'failed')
      ? 'failed'
      : dispatched.some((o) => o.outcome === 'no_submission')
        ? 'no_submission'
        : 'stopped';
    io.stdout.write(
      `${JSON.stringify(
        {
          taskId: latestTask.id,
          shortId: latestTask.id.slice(0, 8),
          title: latestTask.title,
          branch: latestTask.branch,
          phase: overallPhase,
          multi: args.multi,
          candidates: allOutcomes.map((entry) => ({
            runId: entry.cand.runId,
            label: entry.cand.label,
            phase: entry.outcome.outcome,
            ...(entry.outcome.outcome === 'failed'
              ? { error: entry.outcome.error }
              : entry.outcome.outcome === 'no_submission'
                ? { detail: entry.outcome.detail }
                : {}),
          })),
        },
        null,
        2,
      )}\n`,
    );
  }
  return 1;
}

async function runTodoCommand(
  args: ParsedCliArgs,
  configOpts: LoadCliConfigOptions,
  target: string,
  explicitTitle: string | undefined,
  io: CliIo,
): Promise<number> {
  await ensureFolder(args.cwd);
  const { filePart, lineNumber } = parseTodoLocation(target);
  const resolved = await resolveInRoot(args.cwd, filePart);
  const content = await readFile(resolved.absolute, 'utf8');
  const lines = content.split(/\r?\n/);
  if (lineNumber > lines.length) {
    throw new Error(`${resolved.relative} has ${lines.length} lines (requested line ${lineNumber}).`);
  }
  const todos = findTodos(content);
  const todo = todos.find((item) => item.line === lineNumber - 1);
  if (!todo) {
    throw new Error(`No TODO or FIXME comment found at ${resolved.relative}:${lineNumber}.`);
  }
  const fallbackTitle = (todo.text || `${todo.marker} in ${resolved.relative}`).slice(0, 120);
  const rawLine = (lines[todo.line] ?? '').trim();
  const prompt = `Propose edits that implement the ${todo.marker} comment at ${resolved.relative}:${todo.line + 1} and remove the comment:\n\n${rawLine}`;
  return startStatelessTask(args, configOpts, prompt, explicitTitle, io, { initialTitle: fallbackTitle });
}

async function runPlanCommand(
  args: ParsedCliArgs,
  configOpts: LoadCliConfigOptions,
  cmd: Extract<ParsedCliArgs['command'], { kind: 'plan' }>,
  io: CliIo,
): Promise<number> {
  await ensureFolder(args.cwd);
  const stores = openStores(args.cwd, io);
  const current = await checkedOut(args.cwd);

  if (cmd.clear) {
    await stores.plans.clear(current.branch);
    if (args.json) {
      io.stdout.write(`${JSON.stringify({ cleared: true, branch: current.branch }, null, 2)}\n`);
    } else {
      io.stdout.write(`Cleared ${current.branch ? `Plan (${current.branch})` : 'Plan'}.\n`);
    }
    return 0;
  }

  if (cmd.step !== undefined) {
    const markdown = await stores.plans.read(current.branch);
    if (!markdown) {
      throw new Error(`No saved plan exists for ${current.branch ? `branch "${current.branch}"` : 'this folder'}. Create one with: warden plan "<goal>"`);
    }
    const parsed = parsePlanDocument(markdown);
    const allSteps = parsed.sections.flatMap((section) => section.steps);
    if (allSteps.length === 0) {
      throw new Error('The current branch plan contains no "- [ ] <step>" checklist items.');
    }
    if (cmd.step < 1 || cmd.step > allSteps.length) {
      throw new Error(`Plan has ${allSteps.length} steps; step #${cmd.step} does not exist.`);
    }
    const chosen = allSteps[cmd.step - 1]!;
    const stepPrompt = formatPlanStepPrompt(chosen.text);
    const fallbackTitle = deriveTitle(chosen.text);
    return startStatelessTask(args, configOpts, stepPrompt, cmd.title, io, {
      kind: 'task',
      stepKey: normalizePlanStepKey(chosen.text),
      initialTitle: fallbackTitle,
    });
  }

  if (cmd.prompt) {
    return startStatelessTask(args, configOpts, cmd.prompt, cmd.title, io, { kind: 'plan' });
  }

  const markdown = await stores.plans.read(current.branch);
  const planFile = stores.plans.filePath(current.branch);
  if (args.json) {
    const parsed = markdown ? parsePlanDocument(markdown) : undefined;
    io.stdout.write(
      `${JSON.stringify(
        {
          folder: args.cwd,
          branch: current.branch,
          filePath: planFile,
          planFile,
          exists: Boolean(markdown),
          markdown: markdown ?? null,
          ...(parsed ? { parsed, plan: parsed } : {}),
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }
  if (!markdown) {
    io.stdout.write(`No plan saved for ${args.cwd}${current.branch ? ` (branch: ${current.branch})` : ''}.\nCreate one with: warden plan "<goal>"\n`);
    return 0;
  }
  io.stdout.write(`${markdown.endsWith('\n') ? markdown : `${markdown}\n`}`);
  return 0;
}

export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  const defaultColor = Boolean(io.isTTY) && !(io.env ?? process.env).NO_COLOR;
  let parsed: ParsedCliArgs;
  try {
    parsed = parseCliArgs(argv, io.cwd ?? process.cwd(), defaultColor);
  } catch (error) {
    io.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\nRun "warden --help" for usage.\n`);
    return 2;
  }

  const configOpts: LoadCliConfigOptions = {
    ...(parsed.configPath ? { configPath: parsed.configPath } : {}),
    ...(io.homeDir ? { homeDir: io.homeDir } : {}),
    ...(io.platform ? { platform: io.platform } : {}),
    ...(io.env ? { env: io.env } : {}),
  };

  try {
    switch (parsed.command.kind) {
      case 'help':
        io.stdout.write(formatUsage());
        return 0;
      case 'version':
        io.stdout.write(`${CLI_VERSION}\n`);
        return 0;
      case 'check':
        return await runCheckCommand(parsed, configOpts, io);
      case 'rpc':
        return await runRpcCommand(parsed, configOpts, io);
      case 'worker':
        return await runWorkerCommand(parsed, configOpts, parsed.command.taskId, parsed.command.runId, parsed.command.token, io);
      case 'list':
        return await runListCommand(parsed, io);
      case 'diff':
        return await runDiffCommand(parsed, parsed.command.taskId, parsed.command.runSelector, io);
      case 'accept':
        return await runAcceptCommand(parsed, configOpts, parsed.command.taskId, parsed.command.runSelector, io);
      case 'reject':
        return await runRejectCommand(parsed, parsed.command.taskId, parsed.command.runSelector, io);
      case 'comment':
        return await runCommentCommand(parsed, configOpts, parsed.command, io);
      case 'stop':
        return await runStopCommand(parsed, parsed.command.taskId, parsed.command.runSelector, io);
      case 'delete':
        return await runDeleteCommand(parsed, parsed.command.taskId, io);
      case 'move-branch':
        return await runMoveBranchCommand(parsed, configOpts, parsed.command.taskId, io);
      case 'todos':
        return await runTodosCommand(parsed, parsed.command.subpath, io);
      case 'todo':
        return await runTodoCommand(parsed, configOpts, parsed.command.target, parsed.command.title, io);
      case 'plan':
        return await runPlanCommand(parsed, configOpts, parsed.command, io);
      case 'run':
        return await startStatelessTask(parsed, configOpts, parsed.command.prompt, parsed.command.title, io);
    }
  } catch (error) {
    io.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
