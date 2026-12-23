import { readdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import Anthropic from '@anthropic-ai/sdk';
import {
  AcpReadinessCheck,
  AcpSession,
  ApiSession,
  EDIT_INSTRUCTIONS,
  EditSession,
  EditToolServer,
  PLAN_INSTRUCTIONS,
  PlanStore,
  ReviewFileWatcher,
  TaskStore,
  acpErrorMessage,
  checkedOut,
  composeSlotPrompt,
  dataDirectory,
  fileEditStore,
  previewEdits,
  previewEditsSettled,
  resolveAcpBinding,
  resolveInRoot,
  resolveMultiRunLabels,
  validateAcpBinding,
} from '@warden/engine';
import type { EditSubmission, EditVerdict } from '@warden/engine';
import { DiagnosticLog, findTodos, formatPlanLabel, formatPlanStepPrompt, isPlanPath, parsePlanDocument } from '@warden/shared';
import type { Task, TodoComment } from '@warden/shared';
import { formatUsage, parseCliArgs, type ParsedCliArgs } from './args.js';
import { loadCliConfig, resolveAcpProfile, type LoadCliConfigOptions } from './config.js';
import { formatSubmissionReview } from './diff.js';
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
}

/**
 * Buffers incoming lines from `stdin` so multi-step review decisions piped into non-TTY inputs
 * never drop lines emitted before a submission prompt starts waiting.
 */
class PromptReader {
  private readonly rl: readline.Interface;
  private readonly queue: string[] = [];
  private readonly waiters: Array<(line: string | undefined) => void> = [];
  private closed = false;

  constructor(
    input: Readable,
    private readonly output: Writable,
    private readonly interactive: boolean,
  ) {
    this.rl = readline.createInterface({ input, terminal: false });
    this.rl.on('line', (line) => {
      const waiter = this.waiters.shift();
      if (waiter) waiter(line);
      else this.queue.push(line);
    });
    this.rl.once('close', () => {
      this.closed = true;
      while (this.waiters.length > 0) this.waiters.shift()!(undefined);
    });
  }

  async ask(prompt: string, signal?: AbortSignal): Promise<string | undefined> {
    if (signal?.aborted) return undefined;
    if (this.interactive || prompt) this.output.write(prompt);
    if (this.queue.length > 0) return this.queue.shift();
    if (this.closed) return undefined;
    return new Promise<string | undefined>((resolve) => {
      const onLine = (line: string | undefined) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(line);
      };
      const onAbort = () => {
        const index = this.waiters.indexOf(onLine);
        if (index >= 0) this.waiters.splice(index, 1);
        resolve(undefined);
      };
      this.waiters.push(onLine);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  close() {
    this.closed = true;
    this.rl.close();
    while (this.waiters.length > 0) this.waiters.shift()!(undefined);
  }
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

function parseReviewComment(raw: string): string {
  const trimmed = raw.trim();
  const match = /^(?:c|comment|r|reject)\s*:\s*(.+)$/is.exec(trimmed);
  return match ? match[1]!.trim() : trimmed;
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

const openTaskStore = (cwd: string, io: CliIo) => new TaskStore(cwd, dataDirectory(cwd, io.env ?? process.env));

async function runListCommand(args: ParsedCliArgs, io: CliIo): Promise<number> {
  await ensureFolder(args.cwd);
  const store = openTaskStore(args.cwd, io);
  const [{ tasks }, current] = await Promise.all([store.load(), checkedOut(args.cwd)]);
  if (args.json) {
    io.stdout.write(`${JSON.stringify({ folder: args.cwd, branch: current.branch, tasks }, null, 2)}\n`);
    return 0;
  }
  if (tasks.length === 0) {
    io.stdout.write(`No tasks saved for ${args.cwd}${current.branch ? ` (branch: ${current.branch})` : ''}.\n`);
    return 0;
  }
  for (const task of tasks) {
    const shortId = task.id.slice(0, 8);
    const status = task.status === 'applied' ? 'applied' : 'open   ';
    const branchLabel = task.branch ? `[${task.branch}]` : '[no-branch]';
    const agentLabel = task.agent.kind === 'anthropic' ? `anthropic:${task.agent.model}` : 'acp';
    io.stdout.write(`${shortId}  ${status}  ${branchLabel}  (${agentLabel})  ${task.title}\n`);
  }
  return 0;
}

async function runDeleteCommand(args: ParsedCliArgs, taskIdQuery: string, io: CliIo): Promise<number> {
  await ensureFolder(args.cwd);
  const store = openTaskStore(args.cwd, io);
  const { tasks } = await store.load();
  const target = resolveTaskByIdOrPrefix(tasks, taskIdQuery);
  const editsDir = path.join(store.directory, 'edits');
  const entries = await readdir(editsDir).catch(() => [] as string[]);
  await Promise.all(
    entries
      .filter((name) => name === `${target.id}.json` || (name.startsWith(`${target.id}.run-`) && name.endsWith('.json')))
      .map((name) => rm(path.join(editsDir, name), { force: true })),
  );
  await store.remove(target.id);
  io.stdout.write(`Deleted task ${target.id.slice(0, 8)} (${target.title}).\n`);
  return 0;
}

async function runMoveBranchCommand(args: ParsedCliArgs, taskIdQuery: string, io: CliIo): Promise<number> {
  await ensureFolder(args.cwd);
  const store = openTaskStore(args.cwd, io);
  const [{ tasks }, current] = await Promise.all([store.load(), checkedOut(args.cwd)]);
  const target = resolveTaskByIdOrPrefix(tasks, taskIdQuery);
  await store.setBranch(target.id, current.branch);
  io.stdout.write(`Moved task ${target.id.slice(0, 8)} (${target.title}) to ${current.branch ? `branch "${current.branch}"` : 'no branch'}.\n`);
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

async function runMultiTaskPrompt(
  args: ParsedCliArgs,
  configOpts: LoadCliConfigOptions,
  prompt: string,
  explicitTitle: string | undefined,
  io: CliIo,
  instructions = EDIT_INSTRUCTIONS,
): Promise<number> {
  await ensureFolder(args.cwd);
  const config = await loadCliConfig(configOpts);
  if (config.multiRunAgents.length === 0) {
    const hint = config.source === 'defaults' ? '~/.config/warden/config.json (or warden.multiRunAgents in VS Code User settings)' : config.source;
    throw new Error(`No Multi-Run agents are configured. Add a "multiRunAgents" array to ${hint}.`);
  }

  const labels = resolveMultiRunLabels(config.multiRunAgents);
  const resolvedSlots = config.multiRunAgents.map((slot, index) => {
    const runId = `run-${index + 1}`;
    const label = labels[index]!;
    const fullPrompt = composeSlotPrompt(prompt, slot.prompt);
    if (slot.agent === 'anthropic') {
      const model = slot.model ?? args.model ?? config.anthropicModel;
      return {
        index,
        runId,
        label,
        promptNote: slot.prompt,
        fullPrompt,
        agentDisplay: `anthropic:${model}`,
        target: { kind: 'anthropic' as const, model },
      };
    }
    const profile = resolveAcpProfile(config, slot.agent);
    return {
      index,
      runId,
      label,
      promptNote: slot.prompt,
      fullPrompt,
      agentDisplay: `acp:${profile.id}`,
      target: { kind: 'acp' as const, profile },
    };
  });

  const store = openTaskStore(args.cwd, io);
  const plans = new PlanStore(args.cwd, store.directory);
  const current = await checkedOut(args.cwd);
  const planFile = plans.filePath(current.branch);
  const title = deriveTitle(prompt, explicitTitle);
  const allAnthropic = resolvedSlots.every((slot) => slot.target.kind === 'anthropic');
  const task = await store.create({
    title,
    agent: allAnthropic ? { kind: 'anthropic', model: (resolvedSlots[0]!.target as { kind: 'anthropic'; model: string }).model } : { kind: 'acp' },
    branch: current.branch,
  });
  const binding = await resolveAcpBinding(store, task.id);
  const log = new DiagnosticLog();
  const reader = new PromptReader(io.stdin, io.stdout, Boolean(io.isTTY));

  type RuntimeSlot = (typeof resolvedSlots)[number] & {
    state: 'running' | 'waiting_review' | 'ended';
    editsFile: string;
    edits?: EditSession;
    tools?: EditToolServer;
    session?: AcpSession | ApiSession;
    applySettled?: () => void;
    rejected?: boolean;
    failure?: string;
    noSubmissionReply?: string;
  };

  interface PendingCliReview {
    slot: RuntimeSlot;
    submission: EditSubmission;
    signal: AbortSignal;
    resolve: (verdict: EditVerdict) => void;
    reject: (reason: Error) => void;
  }

  const runtimeSlots: RuntimeSlot[] = resolvedSlots.map((slot) => ({
    ...slot,
    state: 'running',
    editsFile: path.join(store.directory, 'edits', `${task.id}.${slot.runId}.json`),
  }));

  const readyQueue: PendingCliReview[] = [];
  const deferredQueue: PendingCliReview[] = [];
  let activeMultiPrompt:
    | {
        item: PendingCliReview;
        abort: AbortController;
        stale?: Array<{ id: number; reason: string }>;
      }
    | undefined;
  let reconcilingMultiDisk = false;
  let reconcileMultiQueued = false;
  let triggerMultiDiskCheck = () => {};
  const multiWatcher = new ReviewFileWatcher(() => triggerMultiDiskCheck());
  const syncMultiWatcher = () => {
    const paths = new Set<string>();
    const planFiles = new Set<string>();
    const pendingItems = [...(activeMultiPrompt ? [activeMultiPrompt.item] : []), ...readyQueue, ...deferredQueue];
    for (const entry of pendingItems) {
      for (const rec of entry.submission.records) {
        paths.add(rec.path);
        if (isPlanPath(rec.path)) planFiles.add(planFile);
      }
    }
    void multiWatcher.sync(args.cwd, paths, { planFiles });
  };
  triggerMultiDiskCheck = () => {
    void (async () => {
      if (stopped || acceptedSlot) return;
      if (reconcilingMultiDisk) {
        reconcileMultiQueued = true;
        return;
      }
      reconcilingMultiDisk = true;
      try {
        const now = await checkedOut(args.cwd);
        if (task.branch !== null && now.branch !== task.branch) return;
        syncMultiWatcher();

        for (const queue of [readyQueue, deferredQueue]) {
          for (let i = queue.length - 1; i >= 0; i--) {
            const entry = queue[i]!;
            if (entry.signal.aborted) continue;
            const latest = await previewEditsSettled(args.cwd, entry.slot.edits!.snapshot().list, undefined, { planFile }).catch(() => undefined);
            if (!latest || latest.failures.length === 0) continue;
            const after = await checkedOut(args.cwd);
            if (task.branch !== null && after.branch !== task.branch) return;
            const idx = queue.indexOf(entry);
            if (idx >= 0 && !entry.signal.aborted) {
              queue.splice(idx, 1);
              const lines = latest.failures.map((row) => `Edit #${row.id} cannot be applied: ${row.reason}`).join('; ');
              io.stderr.write(`\n[${entry.slot.label}] Target files changed on disk (${lines}). Asking ${entry.slot.label} to update…\n`);
              entry.resolve({ decision: 'stale', failures: latest.failures });
            }
          }
        }

        const currentPrompt = activeMultiPrompt;
        if (currentPrompt && !currentPrompt.item.signal.aborted && !currentPrompt.abort.signal.aborted) {
          const latest = await previewEditsSettled(args.cwd, currentPrompt.item.slot.edits!.snapshot().list, undefined, { planFile }).catch(() => undefined);
          if (latest && latest.failures.length > 0) {
            const after = await checkedOut(args.cwd);
            if (task.branch === null || after.branch === task.branch) {
              if (activeMultiPrompt === currentPrompt && !currentPrompt.abort.signal.aborted) {
                currentPrompt.stale = latest.failures;
                currentPrompt.abort.abort();
              }
            }
          }
        }
      } finally {
        reconcilingMultiDisk = false;
        if (reconcileMultiQueued && !stopped && !acceptedSlot) {
          reconcileMultiQueued = false;
          multiWatcher.poke();
        }
      }
    })();
  };
  let wakeCoordinator: (() => void) | undefined;
  const notifyCoordinator = () => {
    const fn = wakeCoordinator;
    wakeCoordinator = undefined;
    fn?.();
  };
  const waitForWake = () =>
    new Promise<void>((resolve) => {
      wakeCoordinator = resolve;
    });

  let stopped = false;
  let interruptedBySignal = false;
  let acceptedSlot: RuntimeSlot | undefined;
  let appliedFiles = 0;

  const stopSiblings = (exceptRunId?: string) => {
    for (const slot of runtimeSlots) {
      if (slot.runId === exceptRunId) continue;
      void slot.session?.disconnect().catch(() => undefined);
    }
  };

  const requestStopAll = () => {
    if (stopped) return;
    stopped = true;
    stopSiblings();
    notifyCoordinator();
  };

  const onSigint = () => {
    interruptedBySignal = true;
    requestStopAll();
  };
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigint);

  const validate = async () => {
    if (stopped || acceptedSlot) throw new Error('Task stopped.');
    const now = await checkedOut(args.cwd);
    if (task.branch !== null && now.branch !== task.branch) {
      throw new Error(`Task belongs to branch "${task.branch}", but "${now.branch ?? 'detached HEAD'}" is checked out.`);
    }
    await validateAcpBinding(store, binding);
  };

  let namedBySlot: string | undefined;
  let titleQueue: Promise<void> = Promise.resolve();
  const applySlotTitle = (slotId: string, newTitle: string) => {
    if (stopped || (namedBySlot && namedBySlot !== slotId)) return;
    namedBySlot = slotId;
    titleQueue = titleQueue
      .then(async () => {
        const renamed = await store.rename(task.id, newTitle);
        binding.title = renamed.title;
        for (const s of runtimeSlots) s.session?.retitle(renamed.title);
      })
      .catch(() => undefined);
    return titleQueue;
  };

  const launchSlot = async (slot: RuntimeSlot): Promise<void> => {
    slot.edits = new EditSession({
      root: args.cwd,
      planFile,
      store: fileEditStore(slot.editsFile),
      log,
      titled: (newTitle) => applySlotTitle(slot.runId, newTitle),
      review: (submission, signal) =>
        new Promise<EditVerdict>((resolve, reject) => {
          if (signal.aborted || stopped || acceptedSlot) {
            reject(new Error('Stopped before deciding.'));
            return;
          }
          slot.state = 'waiting_review';
          const item: PendingCliReview = {
            slot,
            submission,
            signal,
            resolve: (verdict) => {
              slot.state = 'running';
              resolve(verdict);
              notifyCoordinator();
            },
            reject,
          };
          signal.addEventListener(
            'abort',
            () => {
              const rIdx = readyQueue.indexOf(item);
              if (rIdx >= 0) readyQueue.splice(rIdx, 1);
              const dIdx = deferredQueue.indexOf(item);
              if (dIdx >= 0) deferredQueue.splice(dIdx, 1);
              syncMultiWatcher();
              reject(new Error('The submission was withdrawn.'));
              notifyCoordinator();
            },
            { once: true },
          );
          readyQueue.push(item);
          syncMultiWatcher();
          multiWatcher.poke();
          notifyCoordinator();
        }),
      applied: (submission) => {
        acceptedSlot = slot;
        appliedFiles = new Set(submission.records.map((record) => record.path)).size;
        stopSiblings(slot.runId);
        slot.applySettled?.();
        slot.applySettled = undefined;
        notifyCoordinator();
      },
      stale: (failures) => {
        const lines = failures.map((row) => `Edit #${row.id} cannot be applied: ${row.reason}`).join('; ');
        io.stderr.write(`Nothing was applied for ${slot.label} (${lines}). Asking ${slot.label} to update against your current files…\n`);
        slot.applySettled?.();
        slot.applySettled = undefined;
        notifyCoordinator();
      },
    });

    try {
      if (slot.target.kind === 'anthropic') {
        const apiSession = new ApiSession({
          binding,
          model: slot.target.model,
          edits: slot.edits,
          instructions,
          client: io.client ?? (() => new Anthropic()),
          validate,
          changed: () => {},
          log,
        });
        slot.session = apiSession;
        await apiSession.connect();
        if (!stopped && !acceptedSlot) await apiSession.send(slot.fullPrompt);
      } else {
        const tools = await EditToolServer.start(slot.edits, log);
        slot.tools = tools;
        let warnedUnconnected = false;
        const acpSession = new AcpSession({
          binding,
          validate,
          tools: {
            instructions,
            mcpServers: [tools.descriptor()],
            turnStarted: () => {
              slot.edits!.turnStarted();
              if (!tools.connected && !warnedUnconnected) {
                warnedUnconnected = true;
                io.stderr.write(`Warning: candidate "${slot.label}" has not connected to Warden's MCP edit tools, so it may be unable to propose edits.\n`);
              }
            },
          },
          allowedTools: () => config.allowedTools,
          changed: () => {},
          log,
        });
        slot.session = acpSession;
        await acpSession.connect(slot.target.profile);
        if (!stopped && !acceptedSlot) await acpSession.send(slot.fullPrompt);
      }

      if (!stopped && !acceptedSlot && !slot.rejected && !slot.edits.snapshot().finished) {
        slot.noSubmissionReply = slot.session.lastReply().trim();
      }
    } catch (error) {
      if (!stopped && !acceptedSlot && !slot.rejected) {
        slot.failure = slot.session?.lastError() ?? acpErrorMessage(error);
      }
    } finally {
      slot.state = 'ended';
      slot.applySettled?.();
      slot.applySettled = undefined;
      await slot.session?.close().catch(() => undefined);
      await slot.tools?.close().catch(() => undefined);
      notifyCoordinator();
    }
  };

  try {
    io.stdout.write(
      `Task ${task.id.slice(0, 8)}: ${task.title} (${runtimeSlots.length}× Multi-Run: ${runtimeSlots.map((s) => `${s.label} [${s.agentDisplay}]`).join(', ')})\n`,
    );

    const slotPromises = runtimeSlots.map((slot) => launchSlot(slot));

    const pruneAborted = (queue: PendingCliReview[]) => {
      for (let i = queue.length - 1; i >= 0; i--) {
        if (queue[i]!.signal.aborted) queue.splice(i, 1);
      }
    };

    while (!stopped && !acceptedSlot) {
      pruneAborted(readyQueue);
      pruneAborted(deferredQueue);

      let current = readyQueue.shift();
      if (!current) {
        const anyRunning = runtimeSlots.some((slot) => slot.state === 'running');
        if (!anyRunning && deferredQueue.length > 0) {
          current = deferredQueue.shift();
        } else if (!anyRunning && deferredQueue.length === 0) {
          break;
        } else {
          await waitForWake();
          continue;
        }
      }

      if (!current) continue;
      const activeReview = current;
      const { slot, submission, signal } = activeReview;
      const preview = await previewEdits(args.cwd, slot.edits!.snapshot().list, { planFile });
      const headerLine = `[Candidate ${slot.index + 1}/${runtimeSlots.length}: ${slot.label} (${slot.agentDisplay})]${slot.promptNote ? ` — "${slot.promptNote}"` : ''}`;
      io.stdout.write(`\n${headerLine}\n${formatSubmissionReview(preview, submission, { color: args.color, branch: task.branch })}\n\n`);

      while (!signal.aborted && !stopped && !acceptedSlot) {
        const hasOtherCandidates =
          readyQueue.length > 0 || deferredQueue.length > 0 || runtimeSlots.some((other) => other !== slot && other.state === 'running');
        const promptText = hasOtherCandidates
          ? `Accept ${slot.label} [y], reject ${slot.label} [r], next candidate [s], stop all [q], or type a comment for ${slot.label}: `
          : `Accept ${slot.label} [y], reject ${slot.label} [r], stop all [q], or type a comment for ${slot.label}: `;
        const promptAbort = new AbortController();
        const onOuterAbort = () => promptAbort.abort();
        signal.addEventListener('abort', onOuterAbort, { once: true });
        const promptState: NonNullable<typeof activeMultiPrompt> = { item: activeReview, abort: promptAbort };
        activeMultiPrompt = promptState;
        syncMultiWatcher();
        let answer: string | undefined;
        try {
          answer = await reader.ask(promptText, promptAbort.signal);
        } finally {
          signal.removeEventListener('abort', onOuterAbort);
          if (activeMultiPrompt === promptState) activeMultiPrompt = undefined;
          syncMultiWatcher();
        }
        if (promptState.stale) {
          const lines = promptState.stale.map((row) => `Edit #${row.id} cannot be applied: ${row.reason}`).join('; ');
          io.stderr.write(`\n[${slot.label}] Target files changed on disk (${lines}). Asking ${slot.label} to update…\n`);
          activeReview.resolve({ decision: 'stale', failures: promptState.stale });
          break;
        }
        if (answer === undefined || signal.aborted || stopped || acceptedSlot) {
          if (!signal.aborted && !acceptedSlot) {
            requestStopAll();
            activeReview.reject(new Error('Stopped before deciding.'));
          }
          break;
        }
        const trimmed = answer.trim();
        if (!trimmed) continue;
        const lower = trimmed.toLowerCase();
        if (lower === 'q' || lower === 'quit' || lower === 'stop') {
          requestStopAll();
          activeReview.reject(new Error('Stopped by user.'));
          break;
        }
        if (lower === 'r' || lower === 'reject' || lower === 'n' || lower === 'no') {
          slot.rejected = true;
          slot.state = 'ended';
          activeReview.reject(new Error('Rejected by user.'));
          void slot.session?.disconnect().catch(() => undefined);
          await rm(slot.editsFile, { force: true }).catch(() => undefined);
          io.stdout.write(`Rejected ${slot.label}.\n`);
          break;
        }
        if ((lower === 's' || lower === 'skip' || lower === 'next') && hasOtherCandidates) {
          deferredQueue.push(activeReview);
          if (readyQueue.length === 0 && runtimeSlots.some((other) => other !== slot && other.state === 'running')) {
            io.stdout.write(`Deferred ${slot.label}; waiting for other candidates…\n`);
          }
          break;
        }
        if (lower === 'y' || lower === 'yes' || lower === 'a' || lower === 'accept') {
          const settled = new Promise<void>((resolve) => {
            slot.applySettled = resolve;
          });
          activeReview.resolve({ decision: 'accept' });
          await settled;
          break;
        }
        const comment = parseReviewComment(trimmed);
        if (!comment) continue;
        io.stdout.write(`Sending comment to ${slot.label}…\n`);
        activeReview.resolve({ decision: 'reject', comment });
        break;
      }
    }

    await Promise.allSettled(slotPromises);
    await Promise.allSettled(runtimeSlots.map((slot) => rm(slot.editsFile, { force: true })));

    if (acceptedSlot) {
      await store.markApplied(task.id);
      io.stdout.write(`Accepted ${acceptedSlot.label} — applied (${appliedFiles} ${appliedFiles === 1 ? 'file' : 'files'} written).\n`);
      return 0;
    }

    if (stopped) {
      io.stderr.write('Stopped. Nothing was written to your files.\n');
      return interruptedBySignal ? 130 : 1;
    }

    if (runtimeSlots.every((slot) => slot.rejected)) {
      await store.remove(task.id).catch(() => undefined);
      io.stderr.write('Rejected. Task discarded; nothing was written to your files.\n');
      return 1;
    }

    for (const slot of runtimeSlots) {
      if (slot.failure) {
        io.stderr.write(`[${slot.label}] Task failed: ${slot.failure}\n`);
      } else if (slot.noSubmissionReply !== undefined) {
        io.stderr.write(
          slot.noSubmissionReply
            ? `[${slot.label}] No submission: finished without calling submit.\n${slot.noSubmissionReply.slice(0, 500)}\n`
            : `[${slot.label}] No submission: finished without calling submit.\n`,
        );
      }
    }
    return 1;
  } finally {
    multiWatcher.close();
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigint);
    reader.close();
    await Promise.allSettled(
      runtimeSlots.map(async (slot) => {
        await slot.session?.close().catch(() => undefined);
        await slot.tools?.close().catch(() => undefined);
      }),
    );
  }
}

async function runTaskPrompt(
  args: ParsedCliArgs,
  configOpts: LoadCliConfigOptions,
  prompt: string,
  explicitTitle: string | undefined,
  io: CliIo,
  instructions = EDIT_INSTRUCTIONS,
): Promise<number> {
  if (args.multi) return runMultiTaskPrompt(args, configOpts, prompt, explicitTitle, io, instructions);
  await ensureFolder(args.cwd);
  const config = await loadCliConfig(configOpts);
  const channel = args.channel ?? config.channel;
  const model = args.model ?? config.anthropicModel;
  const profile = channel === 'acp' ? resolveAcpProfile(config, args.profileId) : undefined;

  const store = openTaskStore(args.cwd, io);
  const plans = new PlanStore(args.cwd, store.directory);
  const current = await checkedOut(args.cwd);
  const planFile = plans.filePath(current.branch);
  const title = deriveTitle(prompt, explicitTitle);
  const task = await store.create({
    title,
    agent: channel === 'anthropic' ? { kind: 'anthropic', model } : { kind: 'acp' },
    branch: current.branch,
  });

  const binding = await resolveAcpBinding(store, task.id);
  const editsFile = path.join(store.directory, 'edits', `${task.id}.json`);
  const log = new DiagnosticLog();
  const reader = new PromptReader(io.stdin, io.stdout, Boolean(io.isTTY));
  let stopped = false;
  let rejected = false;
  let interruptedBySignal = false;
  let appliedFiles = 0;

  let stopActiveSession: (() => Promise<void>) | undefined;
  const requestStop = () => {
    if (stopped) return;
    stopped = true;
    void stopActiveSession?.();
  };

  const onSigint = () => {
    interruptedBySignal = true;
    requestStop();
  };
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigint);

  let session: AcpSession | ApiSession | undefined;
  let singleTitleQueue: Promise<void> = Promise.resolve();
  let agentTitled = false;
  const applyAgentTitle = (newTitle: string, explicit: boolean) => {
    if (stopped || (!explicit && agentTitled)) return;
    if (explicit) agentTitled = true;
    singleTitleQueue = singleTitleQueue
      .then(async () => {
        const renamed = await store.rename(task.id, newTitle);
        binding.title = renamed.title;
        session?.retitle(renamed.title);
      })
      .catch(() => undefined);
    return singleTitleQueue;
  };
  const edits = new EditSession({
    root: args.cwd,
    planFile,
    store: fileEditStore(editsFile),
    log,
    titled: (newTitle) => applyAgentTitle(newTitle, true),
    review: async (submission, signal): Promise<EditVerdict> => {
      const preview = await previewEdits(args.cwd, edits.snapshot().list, { planFile });
      io.stdout.write(`\n${formatSubmissionReview(preview, submission, { color: args.color, branch: task.branch })}\n\n`);

      const promptAbort = new AbortController();
      const onOuterAbort = () => promptAbort.abort();
      signal.addEventListener('abort', onOuterAbort, { once: true });
      let autoStaleFailures: Array<{ id: number; reason: string }> | undefined;
      let checkingDisk = false;
      const watcher = new ReviewFileWatcher(() => {
        if (checkingDisk || stopped || signal.aborted || promptAbort.signal.aborted) return;
        checkingDisk = true;
        void (async () => {
          try {
            const now = await checkedOut(args.cwd);
            if (task.branch !== null && now.branch !== task.branch) return;
            const latest = await previewEditsSettled(args.cwd, edits.snapshot().list, undefined, { planFile }).catch(() => undefined);
            if (!latest || latest.failures.length === 0) return;
            const after = await checkedOut(args.cwd);
            if (task.branch !== null && after.branch !== task.branch) return;
            if (stopped || signal.aborted || promptAbort.signal.aborted) return;
            autoStaleFailures = latest.failures;
            promptAbort.abort();
          } finally {
            checkingDisk = false;
          }
        })();
      });
      await watcher.sync(
        args.cwd,
        submission.records.map((record) => record.path),
        { planFiles: submission.records.some((record) => isPlanPath(record.path)) ? [planFile] : [] },
      );
      if (preview.failures.length > 0) watcher.poke();

      try {
        while (!signal.aborted && !stopped) {
          const answer = await reader.ask('Accept [y], reject [r], stop [q], or type a comment to revise: ', promptAbort.signal);
          if (autoStaleFailures) {
            const lines = autoStaleFailures.map((row) => `Edit #${row.id} cannot be applied: ${row.reason}`).join('; ');
            io.stderr.write(`\nTarget files changed on disk (${lines}). Asking the agent to update against your current files…\n`);
            return { decision: 'stale', failures: autoStaleFailures };
          }
          if (answer === undefined || signal.aborted || stopped) {
            requestStop();
            throw new Error('Stopped before deciding.');
          }
          const trimmed = answer.trim();
          if (!trimmed) continue;
          const lower = trimmed.toLowerCase();
          if (lower === 'q' || lower === 'quit' || lower === 'stop') {
            requestStop();
            throw new Error('Stopped by user.');
          }
          if (lower === 'r' || lower === 'reject' || lower === 'n' || lower === 'no') {
            rejected = true;
            requestStop();
            throw new Error('Rejected by user.');
          }
          if (lower === 'y' || lower === 'yes' || lower === 'a' || lower === 'accept') {
            return { decision: 'accept' };
          }
          const comment = parseReviewComment(trimmed);
          if (!comment) continue;
          io.stdout.write('Sending comment to the agent…\n');
          return { decision: 'reject', comment };
        }
      } finally {
        watcher.close();
        signal.removeEventListener('abort', onOuterAbort);
      }
      throw new Error('The submission was withdrawn.');
    },
    applied: (submission) => {
      appliedFiles = new Set(submission.records.map((record) => record.path)).size;
    },
  });

  const validate = async () => {
    if (stopped) throw new Error('Task stopped.');
    const now = await checkedOut(args.cwd);
    if (task.branch !== null && now.branch !== task.branch) {
      throw new Error(`Task belongs to branch "${task.branch}", but "${now.branch ?? 'detached HEAD'}" is checked out.`);
    }
    await validateAcpBinding(store, binding);
  };

  let tools: EditToolServer | undefined;

  try {
    io.stdout.write(`Task ${task.id.slice(0, 8)}: ${task.title} (${channel === 'anthropic' ? `anthropic:${model}` : `acp:${profile!.id}`})\n`);

    if (channel === 'anthropic') {
      const apiSession = new ApiSession({
        binding,
        model,
        edits,
        instructions,
        client: io.client ?? (() => new Anthropic()),
        validate,
        changed: () => {},
        log,
      });
      session = apiSession;
      stopActiveSession = () => apiSession.disconnect();
      await apiSession.connect();
      if (!stopped) await apiSession.send(prompt);
    } else {
      tools = await EditToolServer.start(edits, log);
      let warnedUnconnected = false;
      const acpSession = new AcpSession({
        binding,
        validate,
        tools: {
          instructions,
          mcpServers: [tools.descriptor()],
          turnStarted: () => {
            edits.turnStarted();
            if (!tools!.connected && !warnedUnconnected) {
              warnedUnconnected = true;
              io.stderr.write("Warning: the agent has not connected to Warden's MCP edit tools, so it may be unable to propose edits.\n");
            }
          },
        },
        allowedTools: () => config.allowedTools,
        sessionTitle: (newTitle) => {
          void applyAgentTitle(newTitle, false);
        },
        changed: () => {},
        log,
      });
      session = acpSession;
      stopActiveSession = () => acpSession.disconnect();
      await acpSession.connect(profile!);
      if (!stopped) await acpSession.send(prompt);
    }

    if (edits.snapshot().finished) {
      await store.markApplied(task.id);
      io.stdout.write(`Applied (${appliedFiles} ${appliedFiles === 1 ? 'file' : 'files'} written).\n`);
      return 0;
    }

    if (rejected) {
      await rm(editsFile, { force: true }).catch(() => undefined);
      await store.remove(task.id).catch(() => undefined);
      io.stderr.write('Rejected. Task discarded; nothing was written to your files.\n');
      return 1;
    }

    if (stopped) {
      io.stderr.write('Stopped. Nothing was written to your files.\n');
      return interruptedBySignal ? 130 : 1;
    }

    const reply = session.lastReply().trim();
    io.stderr.write(
      reply
        ? `No submission: the agent finished without calling submit.\n${reply.slice(0, 1_000)}\n`
        : 'No submission: the agent finished without calling submit.\n',
    );
    return 1;
  } catch (error) {
    if (rejected) {
      await rm(editsFile, { force: true }).catch(() => undefined);
      await store.remove(task.id).catch(() => undefined);
      io.stderr.write('Rejected. Task discarded; nothing was written to your files.\n');
      return 1;
    }
    if (stopped) {
      io.stderr.write('Stopped. Nothing was written to your files.\n');
      return interruptedBySignal ? 130 : 1;
    }
    const detail = session?.lastError() ?? acpErrorMessage(error);
    io.stderr.write(`Task failed: ${detail}\n`);
    return 1;
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigint);
    reader.close();
    await session?.close().catch(() => undefined);
    await tools?.close().catch(() => undefined);
  }
}

async function runPlanCommand(
  args: ParsedCliArgs,
  configOpts: LoadCliConfigOptions,
  command: Extract<ParsedCliArgs['command'], { kind: 'plan' }>,
  io: CliIo,
): Promise<number> {
  await ensureFolder(args.cwd);
  const store = openTaskStore(args.cwd, io);
  const plans = new PlanStore(args.cwd, store.directory);
  const current = await checkedOut(args.cwd);
  const filePath = plans.filePath(current.branch);

  if (command.clear) {
    await plans.clear(current.branch);
    if (args.json) {
      io.stdout.write(`${JSON.stringify({ folder: args.cwd, branch: current.branch, filePath, cleared: true }, null, 2)}\n`);
    } else {
      io.stdout.write(`Cleared ${formatPlanLabel(current.branch)}.\n`);
    }
    return 0;
  }

  if (command.step !== undefined) {
    const existing = await plans.read(current.branch);
    if (!existing) {
      throw new Error(`No plan saved for ${current.branch ? `branch "${current.branch}"` : 'this folder'}. Create one with: warden plan "<goal>"`);
    }
    const parsed = parsePlanDocument(existing);
    const steps = parsed.sections.flatMap((section) => section.steps);
    const step = steps[command.step - 1];
    if (!step) {
      throw new Error(`Plan has ${steps.length} ${steps.length === 1 ? 'step' : 'steps'}; step #${command.step} does not exist.`);
    }
    const stepPrompt = formatPlanStepPrompt(step.text);
    const stepTitle = command.title ?? step.text.slice(0, 200);
    return runTaskPrompt(args, configOpts, stepPrompt, stepTitle, io, EDIT_INSTRUCTIONS);
  }

  if (command.prompt) {
    return runTaskPrompt(args, configOpts, command.prompt, command.title, io, PLAN_INSTRUCTIONS);
  }

  const existing = await plans.read(current.branch);
  if (args.json) {
    io.stdout.write(
      `${JSON.stringify(
        {
          folder: args.cwd,
          branch: current.branch,
          filePath,
          exists: Boolean(existing),
          ...(existing ? { markdown: existing, parsed: parsePlanDocument(existing) } : {}),
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }

  if (!existing) {
    io.stdout.write(`No plan saved for ${args.cwd}${current.branch ? ` (branch: ${current.branch})` : ''}.\nFile: ${filePath}\n`);
    return 0;
  }

  const parsed = parsePlanDocument(existing);
  io.stdout.write(`${formatPlanLabel(current.branch)} — ${parsed.completedSteps}/${parsed.totalSteps} complete\nFile: ${filePath}\n\n${existing.trimEnd()}\n`);
  return 0;
}

export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  const env = io.env ?? process.env;
  const defaultColor = Boolean(io.isTTY) && !('NO_COLOR' in env) && env.TERM !== 'dumb';

  let args: ParsedCliArgs;
  try {
    args = parseCliArgs(argv, io.cwd ?? process.cwd(), defaultColor);
  } catch (error) {
    io.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n\n${formatUsage()}`);
    return 2;
  }

  const configOpts: LoadCliConfigOptions = {
    ...(args.configPath ? { configPath: args.configPath } : {}),
    ...(io.homeDir ? { homeDir: io.homeDir } : {}),
    ...(io.platform ? { platform: io.platform } : {}),
    env,
  };

  try {
    switch (args.command.kind) {
      case 'help':
        io.stdout.write(formatUsage());
        return 0;
      case 'version':
        io.stdout.write(`${CLI_VERSION}\n`);
        return 0;
      case 'check':
        return await runCheckCommand(args, configOpts, io);
      case 'rpc':
        return await runRpcCommand(args, configOpts, io);
      case 'list':
        return await runListCommand(args, io);
      case 'delete':
        return await runDeleteCommand(args, args.command.taskId, io);
      case 'move-branch':
        return await runMoveBranchCommand(args, args.command.taskId, io);
      case 'todos':
        return await runTodosCommand(args, args.command.subpath, io);
      case 'plan':
        return await runPlanCommand(args, configOpts, args.command, io);
      case 'todo': {
        await ensureFolder(args.cwd);
        const { filePart, lineNumber } = parseTodoLocation(args.command.target);
        const resolved = await resolveInRoot(args.cwd, filePart);
        const content = await readFile(resolved.absolute, 'utf8');
        const lines = content.split(/\r?\n/);
        const todo = findTodos(content).find((item) => item.line === lineNumber - 1);
        if (!todo) {
          throw new Error(`No TODO or FIXME comment found at ${resolved.relative}:${lineNumber}.`);
        }
        const title = args.command.title ?? (todo.text || `${todo.marker} in ${resolved.relative}`).slice(0, 120);
        const rawLine = (lines[todo.line] ?? '').trim();
        const prompt = `Propose edits that implement the ${todo.marker} comment at ${resolved.relative}:${todo.line + 1} and remove the comment:\n\n${rawLine}`;
        return await runTaskPrompt(args, configOpts, prompt, title, io);
      }
      case 'run':
        return await runTaskPrompt(args, configOpts, args.command.prompt, args.command.title, io);
    }
  } catch (error) {
    io.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
