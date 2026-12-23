import { randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { readdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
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
  extractCommentSnippet,
  fileEditStore,
  formatReviewComments,
  previewEdits,
  previewEditsSettled,
  previewSignature,
  readEditList,
  readPlanFileContent,
  resolveAcpBinding,
  resolveInRoot,
  resolveMultiRunLabels,
  validateAcpBinding,
} from '@warden/engine';
import type { AcpProfile, EditSubmission, EditVerdict, ReviewCommentInput } from '@warden/engine';
import { DiagnosticLog, findTodos, formatPlanLabel, formatPlanStepPrompt, isPlanPath, parsePlanDocument } from '@warden/shared';
import type { AcpBinding, Task } from '@warden/shared';
import type { ParsedCliArgs } from './args.js';
import { loadCliConfig, resolveAcpProfile, type CliConfig, type LoadCliConfigOptions } from './config.js';
import { formatUnifiedDiff } from './diff.js';
import { deriveTitle, scanTodosInFolder, type CliIo } from './runner.js';

export type RpcCardStatus = 'review' | 'running' | 'stopping' | 'stopped' | 'rejected' | 'no_submission' | 'failed' | 'idle' | 'applied';

export interface RpcFilePreview {
  path: string;
  absolute?: string;
  create: boolean;
  original?: string;
  proposed?: string;
  unifiedDiff: string;
}

export interface RpcQueuedCommentView {
  id: string;
  path: string;
  startLine: number;
  endLine: number;
  side: 'current' | 'proposed';
  body: string;
}

export interface RpcCandidateSnapshot {
  runId: string;
  label: string;
  agentLabel: string;
  promptNote?: string;
  status: Exclude<RpcCardStatus, 'applied'>;
  statusLabel: string;
  summary?: string;
  notices: string[];
  files: RpcFilePreview[];
  canStop: boolean;
  queuedComments: number;
  queuedCommentItems: RpcQueuedCommentView[];
}

export interface RpcTaskCard {
  id: string;
  title: string;
  branch: string | null;
  onCurrentBranch: boolean;
  taskStatus: 'open' | 'applied';
  channelLabel: string;
  status: RpcCardStatus;
  statusLabel: string;
  summary?: string;
  notices: string[];
  files: RpcFilePreview[];
  canStop: boolean;
  queuedComments: number;
  multi: boolean;
  candidates: RpcCandidateSnapshot[];
}

export interface RpcWorkbenchSnapshot {
  cwd: string;
  branch: string | null;
  configSource: string;
  channel: 'acp' | 'anthropic';
  model: string;
  readiness: {
    status: 'unchecked' | 'checking' | 'authentication_required' | 'ready' | 'error';
    profileId?: string;
    profileLabel?: string;
    message?: string;
  };
  multiRunEnabled: boolean;
  multiRunCount: number;
  counts: {
    active: number;
    review: number;
    running: number;
    applied: number;
    branches: number;
  };
  tasks: RpcTaskCard[];
}

type AcceptOutcome = { applied: true; files: string[] } | { applied: false; stale: Array<{ id: number; reason: string }> };

interface RpcCandidateRun {
  runId: string;
  label: string;
  agentLabel: string;
  promptNote?: string;
  fullPrompt: string;
  target: { kind: 'acp'; profile: AcpProfile } | { kind: 'anthropic'; model: string };
  binding: AcpBinding;
  editsFile: string;
  edits: EditSession;
  tools?: EditToolServer;
  session?: AcpSession | ApiSession;
  review?: {
    submission: EditSubmission;
    decide: (verdict: EditVerdict) => void;
  };
  acceptResolver?: (outcome: AcceptOutcome) => void;
  queuedComments: ReviewCommentInput[];
  runningPromise?: Promise<void>;
  active: boolean;
  stopped: boolean;
  outcome?: 'stopped' | 'rejected' | 'unsubmitted' | 'failed';
  error?: string;
}

interface RpcTaskGroup {
  taskId: string;
  binding: AcpBinding;
  multi: boolean;
  runs: Map<string, RpcCandidateRun>;
  acceptedRunId?: string;
  namedByRunId?: string;
  userRenamed?: boolean;
  titleQueue: Promise<void>;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: number | string | null;
  method?: unknown;
  params?: unknown;
}

const onBranch = (task: Task, branch: string | null) => task.branch === null || task.branch === branch;

export async function runRpcCommand(args: ParsedCliArgs, configOpts: LoadCliConfigOptions, io: CliIo): Promise<number> {
  const folderInfo = await stat(args.cwd).catch(() => undefined);
  if (!folderInfo?.isDirectory()) {
    throw new Error(`Folder does not exist or is not a directory: ${args.cwd}`);
  }

  const verboseLog = (io.env ?? process.env).WARDEN_RPC_LOG === '1';
  const log = new DiagnosticLog((level, line) => {
    if (verboseLog || level === 'error' || level === 'warn') {
      io.stderr.write(`${line}\n`);
    }
  });

  const store = new TaskStore(args.cwd, dataDirectory(args.cwd, io.env ?? process.env), log);
  const plans = new PlanStore(args.cwd, store.directory, log);
  let config: CliConfig = await loadCliConfig(configOpts);
  let multiRunPreference = Boolean(args.multi && config.multiRunAgents.length > 0);
  let branch: string | null = (await checkedOut(args.cwd)).branch;
  let headWatcher: { directory: string; watcher: FSWatcher } | undefined;
  let closed = false;

  const groups = new Map<string, RpcTaskGroup>();
  const deleting = new Set<string>();
  const rpcPreviewSignatures = new Map<string, string>();
  let reconcilingDisk = false;
  let reconcileDiskQueued = false;
  let triggerDiskReconcile = () => {};
  const reviewWatcher = new ReviewFileWatcher(() => triggerDiskReconcile());

  const syncRpcReviewWatcher = async () => {
    if (closed) return;
    const paths = new Set<string>();
    const planFiles = new Set<string>();
    const { tasks } = await store.load().catch(() => ({ tasks: [] as Task[] }));
    const tasksById = new Map(tasks.map((task) => [task.id, task]));
    for (const group of groups.values()) {
      const task = tasksById.get(group.taskId);
      for (const run of group.runs.values()) {
        if (!run.review) continue;
        for (const record of run.review.submission.records) {
          paths.add(record.path);
          if (isPlanPath(record.path)) planFiles.add(plans.filePath(task ? task.branch : branch));
        }
      }
    }
    await reviewWatcher.sync(args.cwd, paths, { planFiles });
  };

  const sendJson = (payload: Record<string, unknown>) => {
    if (closed) return;
    io.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
  };

  let broadcastTimer: ReturnType<typeof setTimeout> | undefined;
  let broadcasting = false;
  let broadcastQueued = false;
  let stateVersion = 0;

  const emitStateNow = async () => {
    if (closed) return;
    if (broadcasting) {
      broadcastQueued = true;
      return;
    }
    broadcasting = true;
    try {
      const versionAtStart = stateVersion;
      const snapshot = await buildSnapshot();
      if (versionAtStart === stateVersion) {
        sendJson({ method: 'stateChanged', params: snapshot });
      } else {
        broadcastQueued = true;
      }
    } catch (error) {
      log.write('warn', 'rpc.broadcast.failed', { message: acpErrorMessage(error) });
    } finally {
      broadcasting = false;
      if (broadcastQueued && !closed) {
        broadcastQueued = false;
        scheduleBroadcast(false);
      }
    }
  };

  const scheduleBroadcast = (bumpVersion = true) => {
    if (bumpVersion) stateVersion++;
    if (closed) return;
    if (broadcasting) {
      broadcastQueued = true;
      return;
    }
    if (broadcastTimer) return;
    broadcastTimer = setTimeout(() => {
      broadcastTimer = undefined;
      void emitStateNow();
    }, 15);
  };

  const readinessCheck = new AcpReadinessCheck(() => scheduleBroadcast(), undefined, undefined, log);

  const effectiveChannel = () => args.channel ?? config.channel;
  const effectiveModel = () => args.model ?? config.anthropicModel;

  const observeBranch = async () => {
    const current = await checkedOut(args.cwd);
    const changed = current.branch !== branch;
    branch = current.branch;
    if (headWatcher?.directory !== current.gitDirectory) {
      headWatcher?.watcher.close();
      headWatcher = undefined;
      if (current.gitDirectory && !closed) {
        try {
          const watcher = watch(current.gitDirectory, (_event, name) => {
            if (name === 'HEAD') {
              void observeBranch().then(() => scheduleBroadcast());
            }
          });
          watcher.on('error', () => {
            watcher.close();
            if (headWatcher?.watcher === watcher) headWatcher = undefined;
          });
          headWatcher = { directory: current.gitDirectory, watcher };
        } catch {
          // Focus / RPC calls still refresh checkedOut.
        }
      }
    }
    if (changed) {
      const { tasks } = await store.load().catch(() => ({ tasks: [] as Task[] }));
      for (const task of tasks) {
        if (onBranch(task, branch)) flushQueuedForTask(task.id);
      }
      reviewWatcher.poke();
    }
  };

  const startReadinessCheck = () => {
    if (effectiveChannel() !== 'acp') return;
    let profile: AcpProfile;
    try {
      profile = resolveAcpProfile(config, args.profileId);
    } catch {
      return;
    }
    void readinessCheck.check(profile, args.cwd).catch(() => undefined);
  };

  const taskBlockedReason = (task: Task | undefined): string | undefined => {
    if (!task) return 'Task was not found.';
    if (!onBranch(task, branch)) {
      return `Check out ${task.branch} to continue this task, or move the task to the current branch.`;
    }
    return undefined;
  };

  const flushQueuedForTask = (taskId: string) => {
    const group = groups.get(taskId);
    if (!group) return;
    for (const run of group.runs.values()) {
      if (run.review && run.queuedComments.length > 0) {
        const batch = run.queuedComments.splice(0);
        run.review.decide({ decision: 'reject', comment: formatReviewComments(batch) });
      }
    }
  };

  const candidateStatus = (run: RpcCandidateRun): { status: Exclude<RpcCardStatus, 'applied'>; statusLabel: string } => {
    if (run.review) return { status: 'review', statusLabel: 'Ready for Review' };
    if (run.active) {
      const sessionStatus = run.session?.currentStatus() ?? 'connecting';
      if (run.stopped || sessionStatus === 'cancelling') return { status: 'stopping', statusLabel: 'Stopping…' };
      const base = sessionStatus === 'connecting' || sessionStatus === 'disconnected' ? 'Connecting…' : 'Reading files & proposing edits…';
      const queued = run.queuedComments.length;
      return {
        status: 'running',
        statusLabel: queued > 0 ? `${base} · ${queued} queued ${queued === 1 ? 'comment' : 'comments'}` : base,
      };
    }
    if (run.outcome === 'failed') return { status: 'failed', statusLabel: 'Failed' };
    if (run.outcome === 'unsubmitted') return { status: 'no_submission', statusLabel: 'No Submission' };
    if (run.outcome === 'rejected') return { status: 'rejected', statusLabel: 'Rejected' };
    if (run.outcome === 'stopped') return { status: 'stopped', statusLabel: 'Stopped' };
    return { status: 'idle', statusLabel: 'Inactive' };
  };

  const previewEditFile = async (
    editsFile: string,
    taskBranch: string | null,
    submissionId?: string,
  ): Promise<{ files: RpcFilePreview[]; notices: string[] }> => {
    const list = await readEditList(editsFile).catch(() => undefined);
    if (!list || list.records.length === 0) return { files: [], notices: [] };
    const preview = await previewEdits(args.cwd, list, { planFile: plans.filePath(taskBranch) });
    if (submissionId && preview.failures.length === 0 && !rpcPreviewSignatures.has(submissionId)) {
      rpcPreviewSignatures.set(submissionId, previewSignature(preview));
    }
    const notices = preview.failures.map((row) => `Edit #${row.id} cannot be applied: ${row.reason}`);
    const files: RpcFilePreview[] = preview.files.map((file) => {
      const displayLabel = isPlanPath(file.path) ? formatPlanLabel(taskBranch) : file.path;
      return {
        path: file.path,
        absolute: file.absolute,
        create: file.original === undefined,
        ...(file.original !== undefined ? { original: file.original } : {}),
        ...(file.proposed !== undefined ? { proposed: file.proposed } : {}),
        unifiedDiff:
          file.proposed !== undefined
            ? formatUnifiedDiff(displayLabel, file.original, file.proposed, { color: false })
            : `${displayLabel}: preview unavailable until stale edits are repaired.`,
      };
    });
    return { files, notices };
  };

  const buildSnapshot = async (): Promise<RpcWorkbenchSnapshot> => {
    await observeBranch();
    const { tasks } = await store.load();
    const channel = effectiveChannel();
    const model = effectiveModel();
    const multiRunCount = config.multiRunAgents.length;
    const multiRunEnabled = multiRunPreference && multiRunCount > 0;

    let readiness: RpcWorkbenchSnapshot['readiness'];
    if (channel === 'anthropic') {
      readiness = { status: 'ready' };
    } else if (config.profiles.length === 0) {
      readiness = { status: 'error', message: `No ACP agent profile configured in ${config.source}.` };
    } else {
      const snap = readinessCheck.snapshot();
      readiness = {
        status: snap.status,
        ...(snap.profile ? { profileId: snap.profile.id, profileLabel: snap.profile.label } : {}),
        ...(snap.message ? { message: snap.message } : {}),
      };
    }

    const cards: RpcTaskCard[] = await Promise.all(
      tasks.map(async (task): Promise<RpcTaskCard> => {
        const here = onBranch(task, branch);
        const defaultChannelLabel = task.agent.kind === 'anthropic' ? `Anthropic · ${task.agent.model}` : 'ACP';

        if (task.status === 'applied') {
          return {
            id: task.id,
            title: task.title,
            branch: task.branch,
            onCurrentBranch: here,
            taskStatus: 'applied',
            channelLabel: defaultChannelLabel,
            status: 'applied',
            statusLabel: 'Applied',
            notices: [],
            files: [],
            canStop: false,
            queuedComments: 0,
            multi: false,
            candidates: [],
          };
        }

        const group = groups.get(task.id);
        if (!group) {
          const fallbackFile = path.join(store.directory, 'edits', `${task.id}.json`);
          const fallbackPreview = await previewEditFile(fallbackFile, task.branch);
          return {
            id: task.id,
            title: task.title,
            branch: task.branch,
            onCurrentBranch: here,
            taskStatus: 'open',
            channelLabel: defaultChannelLabel,
            status: 'idle',
            statusLabel: 'Inactive',
            summary: 'Session ended in a previous process.',
            notices: fallbackPreview.notices,
            files: fallbackPreview.files,
            canStop: false,
            queuedComments: 0,
            multi: false,
            candidates: [],
          };
        }

        const candidateCards: RpcCandidateSnapshot[] = await Promise.all(
          [...group.runs.values()].map(async (run): Promise<RpcCandidateSnapshot> => {
            const { status, statusLabel } = candidateStatus(run);
            const preview = run.review ? await previewEditFile(run.editsFile, task.branch, run.review.submission.id) : { files: [], notices: [] };
            const summary =
              status === 'review'
                ? run.review?.submission.summary
                : status === 'failed' || status === 'no_submission'
                  ? run.error
                  : status === 'rejected'
                    ? 'Result discarded.'
                    : status === 'stopped'
                      ? 'Stopped before submitting edits.'
                      : undefined;
            return {
              runId: run.runId,
              label: run.label,
              agentLabel: run.agentLabel,
              ...(run.promptNote ? { promptNote: run.promptNote } : {}),
              status,
              statusLabel,
              ...(summary ? { summary } : {}),
              notices: preview.notices,
              files: preview.files,
              canStop: run.active && !run.stopped && !run.review && run.session?.currentStatus() !== 'cancelling',
              queuedComments: run.queuedComments.length,
              queuedCommentItems: run.queuedComments.map((item) => ({
                id: item.id,
                path: item.path,
                startLine: item.startLine,
                endLine: item.endLine,
                side: item.side,
                body: item.body,
              })),
            };
          }),
        );

        if (!group.multi) {
          const single = candidateCards[0]!;
          return {
            id: task.id,
            title: task.title,
            branch: task.branch,
            onCurrentBranch: here,
            taskStatus: 'open',
            channelLabel: single.agentLabel,
            status: single.status,
            statusLabel: single.statusLabel,
            ...(single.summary ? { summary: single.summary } : {}),
            notices: single.notices,
            files: single.files,
            canStop: single.canStop,
            queuedComments: single.queuedComments,
            multi: false,
            candidates: [single],
          };
        }

        const total = candidateCards.length;
        const ready = candidateCards.filter((c) => c.status === 'review');
        const running = candidateCards.filter((c) => c.status === 'running');
        const stopping = candidateCards.filter((c) => c.status === 'stopping');
        const canStop = candidateCards.some((c) => c.canStop);
        const queuedTotal = candidateCards.reduce((sum, c) => sum + c.queuedComments, 0);

        let status: RpcCardStatus;
        let statusLabel: string;
        if (ready.length > 0) {
          status = 'review';
          statusLabel = `Ready for Review · ${ready.length}/${total}`;
        } else if (running.length > 0) {
          status = 'running';
          statusLabel = `0/${total} ready · Running`;
        } else if (stopping.length > 0) {
          status = 'stopping';
          statusLabel = 'Stopping…';
        } else if (candidateCards.some((c) => c.status === 'failed')) {
          status = 'failed';
          statusLabel = `Failed · ${total}×`;
        } else if (candidateCards.some((c) => c.status === 'no_submission')) {
          status = 'no_submission';
          statusLabel = `No Submission · ${total}×`;
        } else if (candidateCards.some((c) => c.status === 'rejected')) {
          status = 'rejected';
          statusLabel = 'Rejected';
        } else if (candidateCards.some((c) => c.status === 'stopped')) {
          status = 'stopped';
          statusLabel = 'Stopped';
        } else {
          status = 'idle';
          statusLabel = 'Inactive';
        }

        const primary = ready[0] ?? candidateCards[0]!;
        return {
          id: task.id,
          title: task.title,
          branch: task.branch,
          onCurrentBranch: here,
          taskStatus: 'open',
          channelLabel: `${total}× Multi-Run`,
          status,
          statusLabel,
          ...(primary.summary ? { summary: primary.summary } : {}),
          notices: primary.notices,
          files: primary.files,
          canStop,
          queuedComments: queuedTotal,
          multi: true,
          candidates: candidateCards,
        };
      }),
    );

    const hereOpen = cards.filter((c) => c.onCurrentBranch && c.taskStatus === 'open');
    const hereReview = hereOpen.filter((c) => c.status === 'review');
    const hereRunning = hereOpen.filter((c) => c.status === 'running' || c.canStop);
    const hereApplied = cards.filter((c) => c.onCurrentBranch && c.taskStatus === 'applied');
    const otherBranches = cards.filter((c) => !c.onCurrentBranch);

    return {
      cwd: args.cwd,
      branch,
      configSource: config.source,
      channel,
      model,
      readiness,
      multiRunEnabled,
      multiRunCount,
      counts: {
        active: hereOpen.length,
        review: hereReview.length,
        running: hereRunning.length,
        applied: hereApplied.length,
        branches: otherBranches.length,
      },
      tasks: cards,
    };
  };

  const launchTaskGroup = async (task: Task, prompt: string, useMulti: boolean, instructions = EDIT_INSTRUCTIONS) => {
    const binding = await resolveAcpBinding(store, task.id);
    const planFile = plans.filePath(task.branch);

    const slotSpecs: Array<{
      runId: string;
      label: string;
      agentLabel: string;
      promptNote?: string;
      fullPrompt: string;
      target: RpcCandidateRun['target'];
    }> = [];

    if (useMulti) {
      if (config.multiRunAgents.length === 0) {
        throw new Error(`No Multi-Run agents are configured in ${config.source}.`);
      }
      const labels = resolveMultiRunLabels(config.multiRunAgents);
      config.multiRunAgents.forEach((slot, index) => {
        const runId = `run-${index + 1}`;
        const label = labels[index]!;
        const fullPrompt = composeSlotPrompt(prompt, slot.prompt);
        if (slot.agent === 'anthropic') {
          const slotModel = slot.model ?? effectiveModel();
          slotSpecs.push({
            runId,
            label,
            agentLabel: `Anthropic · ${slotModel}`,
            ...(slot.prompt ? { promptNote: slot.prompt } : {}),
            fullPrompt,
            target: { kind: 'anthropic', model: slotModel },
          });
        } else {
          const profile = resolveAcpProfile(config, slot.agent);
          slotSpecs.push({
            runId,
            label,
            agentLabel: profile.label,
            ...(slot.prompt ? { promptNote: slot.prompt } : {}),
            fullPrompt,
            target: { kind: 'acp', profile },
          });
        }
      });
    } else if (effectiveChannel() === 'anthropic') {
      const m = effectiveModel();
      slotSpecs.push({
        runId: 'run-1',
        label: '#1',
        agentLabel: `Anthropic · ${m}`,
        fullPrompt: prompt,
        target: { kind: 'anthropic', model: m },
      });
    } else {
      const profile = resolveAcpProfile(config, args.profileId);
      slotSpecs.push({
        runId: 'run-1',
        label: profile.label,
        agentLabel: profile.label,
        fullPrompt: prompt,
        target: { kind: 'acp', profile },
      });
    }

    const group: RpcTaskGroup = {
      taskId: task.id,
      binding,
      multi: useMulti,
      runs: new Map(),
      titleQueue: Promise.resolve(),
    };
    groups.set(task.id, group);

    const applyRpcTitle = (runId: string, newTitle: string, fromSessionInfo = false) => {
      if (closed || deleting.has(task.id) || group.userRenamed) return;
      if (fromSessionInfo && group.namedByRunId) return;
      if (group.namedByRunId && group.namedByRunId !== runId) return;
      group.namedByRunId = runId;
      group.titleQueue = group.titleQueue
        .then(async () => {
          if (closed || deleting.has(task.id) || group.userRenamed) return;
          const renamed = await store.rename(task.id, newTitle);
          group.binding = { ...group.binding, title: renamed.title };
          for (const run of group.runs.values()) {
            run.binding = group.binding;
            run.session?.retitle(renamed.title);
          }
          scheduleBroadcast();
        })
        .catch(() => undefined);
      return group.titleQueue;
    };

    for (const spec of slotSpecs) {
      const editsFile =
        !useMulti && spec.runId === 'run-1'
          ? path.join(store.directory, 'edits', `${task.id}.json`)
          : path.join(store.directory, 'edits', `${task.id}.${spec.runId}.json`);

      const candidate = {
        runId: spec.runId,
        label: spec.label,
        agentLabel: spec.agentLabel,
        ...(spec.promptNote ? { promptNote: spec.promptNote } : {}),
        fullPrompt: spec.fullPrompt,
        target: spec.target,
        binding,
        editsFile,
        queuedComments: [],
        active: true,
        stopped: false,
      } as unknown as RpcCandidateRun;

      candidate.edits = new EditSession({
        root: args.cwd,
        planFile,
        store: fileEditStore(editsFile),
        log,
        titled: (newTitle) => applyRpcTitle(spec.runId, newTitle),
        review: (submission, signal) =>
          new Promise<EditVerdict>((resolve, reject) => {
            if (signal.aborted || closed || group.acceptedRunId) {
              reject(new Error('The agent stopped waiting.'));
              return;
            }
            if (candidate.queuedComments.length > 0 && onBranch(task, branch)) {
              const batch = candidate.queuedComments.splice(0);
              scheduleBroadcast();
              resolve({ decision: 'reject', comment: formatReviewComments(batch) });
              return;
            }
            const clearReview = () => {
              if (candidate.review?.submission !== submission) return false;
              candidate.review = undefined;
              void syncRpcReviewWatcher();
              scheduleBroadcast();
              return true;
            };
            candidate.review = {
              submission,
              decide: (verdict) => {
                if (!clearReview()) return;
                if ((verdict.decision === 'reject' || verdict.decision === 'stale') && candidate.queuedComments.length > 0) {
                  const batch = candidate.queuedComments.splice(0);
                  if (verdict.decision === 'reject') {
                    const merged = [formatReviewComments(batch), verdict.comment.trim()].filter(Boolean).join('\n\n');
                    resolve({ decision: 'reject', comment: merged });
                  } else {
                    const merged = [formatReviewComments(batch), verdict.comment?.trim() ?? ''].filter(Boolean).join('\n\n');
                    resolve({ decision: 'stale', failures: verdict.failures, ...(merged ? { comment: merged } : {}) });
                  }
                  return;
                }
                resolve(verdict);
              },
            };
            signal.addEventListener('abort', () => clearReview() && reject(new Error('The agent stopped waiting.')), { once: true });
            void syncRpcReviewWatcher();
            reviewWatcher.poke();
            scheduleBroadcast();
          }),
        applied: (submission) => {
          group.acceptedRunId = candidate.runId;
          const writtenFiles = [...new Set(submission.records.map((record) => record.path))];
          const resolver = candidate.acceptResolver;
          candidate.acceptResolver = undefined;
          for (const sibling of group.runs.values()) {
            if (sibling.runId === candidate.runId) continue;
            sibling.stopped = true;
            sibling.outcome = 'stopped';
            sibling.error = undefined;
            sibling.queuedComments.length = 0;
            if (sibling.active) void sibling.session?.disconnect().catch(() => undefined);
            void rm(sibling.editsFile, { force: true }).catch(() => undefined);
          }
          void rm(candidate.editsFile, { force: true }).catch(() => undefined);
          if (broadcastTimer) {
            clearTimeout(broadcastTimer);
            broadcastTimer = undefined;
          }
          void store
            .markApplied(task.id)
            .catch(() => undefined)
            .then(() => {
              resolver?.({ applied: true, files: writtenFiles });
              void syncRpcReviewWatcher();
              reviewWatcher.poke();
              scheduleBroadcast();
            });
        },
        stale: (failures) => {
          const resolver = candidate.acceptResolver;
          candidate.acceptResolver = undefined;
          resolver?.({ applied: false, stale: [...failures] });
          scheduleBroadcast();
        },
      });

      group.runs.set(spec.runId, candidate);
    }

    const validate = async () => {
      if (closed || deleting.has(task.id) || group.acceptedRunId) throw new Error('Task stopped.');
      const latest = (await store.load()).tasks.find((row) => row.id === task.id);
      const nowBranch = (await checkedOut(args.cwd)).branch;
      if (latest && !onBranch(latest, nowBranch)) {
        throw new Error(`Check out ${latest.branch} to continue this task, or move the task to the current branch.`);
      }
      await validateAcpBinding(store, group.binding);
    };

    for (const candidate of group.runs.values()) {
      const p = (async () => {
        try {
          if (closed || deleting.has(task.id) || candidate.stopped || group.acceptedRunId) {
            candidate.outcome = 'stopped';
            return;
          }
          if (candidate.target.kind === 'anthropic') {
            const apiSession = new ApiSession({
              binding: group.binding,
              model: candidate.target.model,
              edits: candidate.edits,
              instructions,
              client: io.client ?? (() => new Anthropic()),
              validate,
              changed: () => scheduleBroadcast(),
              log,
            });
            candidate.session = apiSession;
            await apiSession.connect();
            if (!candidate.stopped && !closed && !group.acceptedRunId) {
              await apiSession.send(candidate.fullPrompt);
            }
          } else {
            const tools = await EditToolServer.start(candidate.edits, log);
            candidate.tools = tools;
            const acpSession = new AcpSession({
              binding: group.binding,
              validate,
              tools: {
                instructions,
                mcpServers: [tools.descriptor()],
                turnStarted: () => candidate.edits.turnStarted(),
              },
              allowedTools: () => config.allowedTools,
              changed: () => scheduleBroadcast(),
              sessionTitle: (newTitle) => void applyRpcTitle(candidate.runId, newTitle, true),
              log,
            });
            candidate.session = acpSession;
            await acpSession.connect(candidate.target.profile);
            if (!candidate.stopped && !closed && !group.acceptedRunId) {
              await acpSession.send(candidate.fullPrompt);
            }
          }

          if (candidate.stopped || deleting.has(task.id) || closed || (group.acceptedRunId && group.acceptedRunId !== candidate.runId)) {
            candidate.outcome = candidate.outcome ?? 'stopped';
          } else if (!candidate.edits.snapshot().finished) {
            candidate.outcome = 'unsubmitted';
            const reply = candidate.session?.lastReply().trim() ?? '';
            candidate.error = reply ? `The agent finished without submitting edits: ${reply.slice(0, 600)}` : 'The agent finished without submitting edits.';
          }
        } catch (error) {
          if (!candidate.stopped && !deleting.has(task.id) && !closed && !group.acceptedRunId) {
            candidate.outcome = 'failed';
            candidate.error = candidate.session?.lastError() ?? acpErrorMessage(error);
          } else {
            candidate.outcome = candidate.outcome ?? 'stopped';
            candidate.error = undefined;
          }
        } finally {
          candidate.queuedComments.length = 0;
          if (candidate.acceptResolver) {
            const resolver = candidate.acceptResolver;
            candidate.acceptResolver = undefined;
            resolver({ applied: false, stale: [{ id: 0, reason: 'The candidate session ended before edits were applied' }] });
          }
          candidate.active = false;
          await candidate.session?.close().catch(() => undefined);
          await candidate.tools?.close().catch(() => undefined);
          scheduleBroadcast();
        }
      })();
      candidate.runningPromise = p;
    }

    scheduleBroadcast();
  };

  const resolveWaitingCandidate = (taskId: string, runId?: string): RpcCandidateRun => {
    const group = groups.get(taskId);
    if (!group) throw new Error('No active session exists for this task.');
    if (runId) {
      const target = group.runs.get(runId);
      if (!target?.review) throw new Error('No submitted edits are waiting for a decision on this candidate.');
      return target;
    }
    for (const run of group.runs.values()) {
      if (run.review) return run;
    }
    throw new Error('No submitted edits are waiting for a decision.');
  };

  const deleteTaskInternal = async (taskId: string) => {
    deleting.add(taskId);
    try {
      const group = groups.get(taskId);
      if (group) {
        for (const run of group.runs.values()) run.stopped = true;
        await Promise.allSettled([...group.runs.values()].map((run) => run.session?.disconnect()));
        await Promise.allSettled([...group.runs.values()].map((run) => run.runningPromise?.catch(() => undefined)));
        await Promise.allSettled(
          [...group.runs.values()].map(async (run) => {
            run.queuedComments.length = 0;
            await run.session?.close().catch(() => undefined);
            await run.tools?.close().catch(() => undefined);
            await rm(run.editsFile, { force: true }).catch(() => undefined);
          }),
        );
        groups.delete(taskId);
      }
      const editsDir = path.join(store.directory, 'edits');
      const entries = await readdir(editsDir).catch(() => [] as string[]);
      await Promise.all(
        entries
          .filter((name) => name === `${taskId}.json` || (name.startsWith(`${taskId}.run-`) && name.endsWith('.json')))
          .map((name) => rm(path.join(editsDir, name), { force: true })),
      );
      await store.remove(taskId);
      scheduleBroadcast();
    } finally {
      deleting.delete(taskId);
    }
  };

  triggerDiskReconcile = () => {
    void (async () => {
      if (closed) return;
      if (reconcilingDisk) {
        reconcileDiskQueued = true;
        return;
      }
      reconcilingDisk = true;
      try {
        await observeBranch();
        const activeBranch = branch;
        const { tasks } = await store.load().catch(() => ({ tasks: [] as Task[] }));
        const tasksById = new Map(tasks.map((task) => [task.id, task]));
        const liveIds = new Set<string>();
        for (const group of groups.values()) {
          for (const run of group.runs.values()) {
            if (run.review) liveIds.add(run.review.submission.id);
          }
        }
        for (const subId of rpcPreviewSignatures.keys()) {
          if (!liveIds.has(subId)) rpcPreviewSignatures.delete(subId);
        }
        await syncRpcReviewWatcher();

        let shouldBroadcast = false;
        for (const group of groups.values()) {
          if (closed || deleting.has(group.taskId) || group.acceptedRunId) continue;
          const task = tasksById.get(group.taskId);
          if (task?.status !== 'open' || !onBranch(task, activeBranch)) continue;

          for (const run of group.runs.values()) {
            if (!run.review || closed) continue;
            const subId = run.review.submission.id;
            const list = await readEditList(run.editsFile).catch(() => undefined);
            if (!list || list.records.length === 0) continue;
            const preview = await previewEditsSettled(args.cwd, list, 60, { planFile: plans.filePath(task.branch) });

            const headAfter = await checkedOut(args.cwd);
            if (headAfter.branch !== activeBranch || !onBranch(task, headAfter.branch)) {
              await observeBranch();
              continue;
            }
            if (!run.review || run.review.submission.id !== subId) continue;

            if (preview.failures.length > 0) {
              rpcPreviewSignatures.delete(subId);
              log.write('info', 'rpc.review.auto_repropose.conflict', {
                task: task.id,
                run: run.runId,
                submission: subId,
                failed: preview.failures.map((row) => row.id).join(','),
              });
              run.review.decide({ decision: 'stale', failures: preview.failures });
              shouldBroadcast = true;
              continue;
            }

            const sig = previewSignature(preview);
            const prevSig = rpcPreviewSignatures.get(subId);
            rpcPreviewSignatures.set(subId, sig);
            if (prevSig !== undefined && prevSig !== sig) {
              shouldBroadcast = true;
            }
          }
        }
        if (shouldBroadcast && !closed) scheduleBroadcast();
      } catch (error) {
        log.write('warn', 'rpc.review.disk_reconcile.failed', { message: acpErrorMessage(error) });
      } finally {
        reconcilingDisk = false;
        if (reconcileDiskQueued && !closed) {
          reconcileDiskQueued = false;
          reviewWatcher.poke();
        }
      }
    })();
  };

  const shutdownAll = async () => {
    if (closed) return;
    closed = true;
    reviewWatcher.close();
    if (broadcastTimer) clearTimeout(broadcastTimer);
    headWatcher?.watcher.close();
    headWatcher = undefined;
    await readinessCheck.close().catch(() => undefined);
    await Promise.allSettled(
      [...groups.values()].flatMap((group) =>
        [...group.runs.values()].map(async (run) => {
          run.stopped = true;
          await run.session?.close().catch(() => undefined);
          await run.tools?.close().catch(() => undefined);
          await run.runningPromise?.catch(() => undefined);
        }),
      ),
    );
  };

  const handleMethod = async (method: string, rawParams: unknown): Promise<unknown> => {
    const params = (rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams) ? rawParams : {}) as Record<string, unknown>;
    const str = (key: string, max = 500): string => {
      const v = params[key];
      if (typeof v !== 'string' || !v.trim() || v.length > max || v.includes('\0')) {
        throw new Error(`Invalid parameter "${key}".`);
      }
      return v.trim();
    };
    const optStr = (key: string, max = 500): string | undefined => {
      const v = params[key];
      if (v === undefined || v === null) return undefined;
      if (typeof v !== 'string' || !v.trim() || v.length > max || v.includes('\0')) {
        throw new Error(`Invalid parameter "${key}".`);
      }
      return v.trim();
    };

    switch (method) {
      case 'initialize': {
        if (typeof params.multiRunEnabled === 'boolean' && config.multiRunAgents.length > 0) {
          multiRunPreference = params.multiRunEnabled;
        }
        startReadinessCheck();
        return buildSnapshot();
      }
      case 'getState':
        return buildSnapshot();
      case 'reloadConfig':
      case 'checkAgent': {
        config = await loadCliConfig(configOpts);
        if (config.multiRunAgents.length === 0) multiRunPreference = false;
        startReadinessCheck();
        return buildSnapshot();
      }
      case 'toggleMultiRun': {
        config = await loadCliConfig(configOpts);
        if (config.multiRunAgents.length === 0) {
          multiRunPreference = false;
          scheduleBroadcast();
          const hint = config.source === 'defaults' ? '~/.config/warden/config.json (or warden.multiRunAgents in VS Code User settings)' : config.source;
          throw new Error(`Configure "multiRunAgents" in ${hint} to enable Multi-Run.`);
        }
        multiRunPreference = typeof params.enabled === 'boolean' ? params.enabled : !multiRunPreference;
        scheduleBroadcast();
        return { multiRunEnabled: multiRunPreference, multiRunCount: config.multiRunAgents.length };
      }
      case 'createTask': {
        const prompt = str('prompt', 100_000);
        const explicitTitle = optStr('title', 200);
        const useMulti = typeof params.multi === 'boolean' ? params.multi : multiRunPreference && config.multiRunAgents.length > 0;
        if (useMulti && config.multiRunAgents.length === 0) {
          throw new Error(`No Multi-Run agents are configured in ${config.source}.`);
        }
        // Validate profile resolution upfront before persisting a task record.
        if (useMulti) {
          for (const slot of config.multiRunAgents) {
            if (slot.agent !== 'anthropic') resolveAcpProfile(config, slot.agent);
          }
        } else if (effectiveChannel() === 'acp') {
          resolveAcpProfile(config, args.profileId);
        }

        const current = await checkedOut(args.cwd);
        branch = current.branch;
        const allAnthropic = useMulti && config.multiRunAgents.length > 0 && config.multiRunAgents.every((slot) => slot.agent === 'anthropic');
        const agent = allAnthropic
          ? { kind: 'anthropic' as const, model: config.multiRunAgents[0]!.model ?? effectiveModel() }
          : !useMulti && effectiveChannel() === 'anthropic'
            ? { kind: 'anthropic' as const, model: effectiveModel() }
            : { kind: 'acp' as const };
        const task = await store.create({
          title: deriveTitle(prompt, explicitTitle),
          agent,
          branch: current.branch,
        });
        const isPlanTask = params.plan === true;
        await launchTaskGroup(task, prompt, useMulti, isPlanTask ? PLAN_INSTRUCTIONS : EDIT_INSTRUCTIONS);
        return { taskId: task.id, title: task.title, multi: useMulti };
      }
      case 'getPlan': {
        await observeBranch();
        const filePath = plans.filePath(branch);
        const markdown = await plans.read(branch);
        return {
          branch,
          filePath,
          exists: Boolean(markdown),
          markdown: markdown ?? null,
          plan: markdown ? parsePlanDocument(markdown) : null,
        };
      }
      case 'clearPlan': {
        await observeBranch();
        await plans.clear(branch);
        scheduleBroadcast();
        return { ok: true, branch };
      }
      case 'createPlanTask': {
        return handleMethod('createTask', { ...params, plan: true });
      }
      case 'startPlanStep': {
        const stepText = str('stepText', 10_000);
        const prompt = formatPlanStepPrompt(stepText);
        return handleMethod('createTask', {
          prompt,
          title: deriveTitle(stepText),
          ...(typeof params.multi === 'boolean' ? { multi: params.multi } : {}),
        });
      }
      case 'implementTodo': {
        const filePart = str('file', 4_000);
        const line = params.line;
        if (typeof line !== 'number' || !Number.isInteger(line) || line < 1) {
          throw new Error('Parameter "line" must be a 1-based line number.');
        }
        const resolved = await resolveInRoot(args.cwd, filePart);
        const content = await readFile(resolved.absolute, 'utf8');
        const lines = content.split(/\r?\n/);
        const todo = findTodos(content).find((item) => item.line === line - 1);
        if (!todo) {
          throw new Error(`No TODO or FIXME comment found at ${resolved.relative}:${line}.`);
        }
        const title = (todo.text || `${todo.marker} in ${resolved.relative}`).slice(0, 120);
        const rawLine = (lines[todo.line] ?? '').trim();
        const prompt = `Propose edits that implement the ${todo.marker} comment at ${resolved.relative}:${todo.line + 1} and remove the comment:\n\n${rawLine}`;
        return handleMethod('createTask', {
          prompt,
          title,
          ...(typeof params.multi === 'boolean' ? { multi: params.multi } : {}),
        });
      }
      case 'listTodos': {
        const subpath = optStr('subpath', 4_000);
        const todos = await scanTodosInFolder(args.cwd, subpath);
        return {
          todos: todos.map(({ path: file, item }) => ({
            path: file,
            line: item.line + 1,
            marker: item.marker,
            text: item.text,
          })),
        };
      }
      case 'acceptEdits': {
        const taskId = str('taskId');
        const runId = optStr('runId', 100);
        await observeBranch();
        const task = (await store.load()).tasks.find((row) => row.id === taskId);
        const blocked = taskBlockedReason(task);
        if (blocked) throw new Error(blocked);
        const candidate = resolveWaitingCandidate(taskId, runId);
        const outcome = await new Promise<AcceptOutcome>((resolve) => {
          candidate.acceptResolver = resolve;
          candidate.review!.decide({ decision: 'accept' });
        });
        return outcome;
      }
      case 'rejectEdits': {
        const taskId = str('taskId');
        const runId = optStr('runId', 100);
        await observeBranch();
        const task = (await store.load()).tasks.find((row) => row.id === taskId);
        const blocked = taskBlockedReason(task);
        if (blocked) throw new Error(blocked);
        const candidate = resolveWaitingCandidate(taskId, runId);
        const group = groups.get(taskId)!;

        candidate.stopped = true;
        candidate.outcome = 'rejected';
        candidate.error = undefined;
        candidate.review = undefined;
        candidate.queuedComments.length = 0;
        scheduleBroadcast();

        await candidate.session?.disconnect().catch(() => undefined);
        await candidate.runningPromise?.catch(() => undefined);
        await candidate.session?.close().catch(() => undefined);
        await candidate.tools?.close().catch(() => undefined);
        await rm(candidate.editsFile, { force: true }).catch(() => undefined);

        const hasRemaining = [...group.runs.values()].some((run) => run.runId !== candidate.runId && ((run.active && !run.stopped) || Boolean(run.review)));
        if (!hasRemaining) {
          await deleteTaskInternal(taskId);
          return { ok: true, taskDeleted: true };
        }
        scheduleBroadcast();
        return { ok: true, taskDeleted: false };
      }
      case 'submitComment': {
        const taskId = str('taskId');
        const runId = optStr('runId', 100) ?? 'run-1';
        const filePath = str('path', 4_000);
        const body = str('body', 20_000);
        const side = params.side === 'current' ? 'current' : 'proposed';
        const startLine = typeof params.startLine === 'number' && Number.isInteger(params.startLine) && params.startLine >= 1 ? params.startLine : 1;
        const endLine = typeof params.endLine === 'number' && Number.isInteger(params.endLine) && params.endLine >= startLine ? params.endLine : startLine;

        await observeBranch();
        const task = (await store.load()).tasks.find((row) => row.id === taskId);
        const blocked = taskBlockedReason(task);
        if (blocked) throw new Error(blocked);

        const group = groups.get(taskId);
        const candidate = group?.runs.get(runId);
        if (!candidate?.active || candidate.stopped) {
          throw new Error('This candidate session is no longer active.');
        }

        let sourceText = '';
        const planFile = plans.filePath(task ? task.branch : branch);
        if (side === 'proposed') {
          const preview = await previewEdits(args.cwd, candidate.edits.snapshot().list, { planFile }).catch(() => undefined);
          sourceText = preview?.files.find((f) => f.path === filePath)?.proposed ?? '';
        } else if (isPlanPath(filePath)) {
          sourceText = (await readPlanFileContent(planFile).catch(() => undefined)) ?? '';
        } else {
          const resolved = await resolveInRoot(args.cwd, filePath);
          sourceText = await readFile(resolved.absolute, 'utf8').catch(() => '');
        }
        const comment: ReviewCommentInput = {
          id: randomUUID(),
          path: filePath,
          startLine,
          endLine,
          side,
          snippet: extractCommentSnippet(sourceText, startLine, endLine),
          body,
        };

        if (candidate.review) {
          const batch = [...candidate.queuedComments.splice(0), comment];
          candidate.review.decide({ decision: 'reject', comment: formatReviewComments(batch) });
          scheduleBroadcast();
          return { status: 'sent', commentId: comment.id };
        }
        candidate.queuedComments.push(comment);
        scheduleBroadcast();
        return { status: 'queued', commentId: comment.id };
      }
      case 'deleteQueuedComment': {
        const taskId = str('taskId');
        const runId = optStr('runId', 100) ?? 'run-1';
        const commentId = str('commentId');
        const candidate = groups.get(taskId)?.runs.get(runId);
        if (!candidate) return { removed: false };
        const idx = candidate.queuedComments.findIndex((item) => item.id === commentId);
        if (idx < 0) return { removed: false };
        candidate.queuedComments.splice(idx, 1);
        scheduleBroadcast();
        return { removed: true };
      }
      case 'stopTask': {
        const taskId = str('taskId');
        const runId = optStr('runId', 100);
        const group = groups.get(taskId);
        if (!group) return { ok: true };
        const targets = runId ? (group.runs.get(runId) ? [group.runs.get(runId)!] : []) : [...group.runs.values()];
        for (const target of targets) {
          if (!target.active && target.outcome) continue;
          target.stopped = true;
          target.outcome = 'stopped';
          target.error = undefined;
        }
        scheduleBroadcast();
        await Promise.allSettled(targets.map((target) => (target.active ? target.session?.disconnect() : Promise.resolve())));
        await Promise.allSettled(targets.map((target) => target.runningPromise?.catch(() => undefined)));
        scheduleBroadcast();
        return { ok: true };
      }
      case 'deleteTask': {
        const taskId = str('taskId');
        await deleteTaskInternal(taskId);
        return { ok: true };
      }
      case 'renameTask': {
        const taskId = str('taskId');
        const title = str('title', 200);
        const renamed = await store.rename(taskId, title);
        const group = groups.get(taskId);
        if (group) {
          group.userRenamed = true;
          group.binding = { ...group.binding, title: renamed.title };
          for (const run of group.runs.values()) {
            run.binding = group.binding;
            run.session?.retitle(renamed.title);
          }
        }
        scheduleBroadcast();
        return { title: renamed.title };
      }
      case 'moveTask': {
        const taskId = str('taskId');
        const offset = params.offset;
        if (offset !== -1 && offset !== 1) throw new Error('Offset must be -1 or 1.');
        await observeBranch();
        const { tasks } = await store.load();
        const target = tasks.find((row) => row.id === taskId);
        if (!target) throw new Error('Task was not found.');
        const here = onBranch(target, branch);
        const rows = tasks.filter((row) => (here ? onBranch(row, branch) : row.branch === target.branch));
        const index = rows.indexOf(target);
        const nextIndex = index + offset;
        if (index >= 0 && nextIndex >= 0 && nextIndex < rows.length) {
          await store.move(target.id, (offset < 0 ? rows[nextIndex] : rows[nextIndex + 1])?.id ?? null);
          scheduleBroadcast();
        }
        return { ok: true };
      }
      case 'moveTaskToBranch': {
        const taskId = str('taskId');
        await observeBranch();
        await store.setBranch(taskId, branch);
        flushQueuedForTask(taskId);
        reviewWatcher.poke();
        scheduleBroadcast();
        return { branch };
      }
      case 'shutdown': {
        await shutdownAll();
        return { ok: true };
      }
      default:
        throw Object.assign(new Error(`Unknown RPC method: ${method}`), { rpcCode: -32601 });
    }
  };

  return new Promise<number>((resolve) => {
    const rl = readline.createInterface({ input: io.stdin, terminal: false });
    const inFlight = new Set<Promise<void>>();
    let finished = false;

    const finish = async () => {
      if (finished) return;
      finished = true;
      rl.close();
      await Promise.allSettled([...inFlight]);
      await shutdownAll();
      resolve(0);
    };

    let requestChain: Promise<void> = Promise.resolve();

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: JsonRpcRequest;
      try {
        msg = JSON.parse(trimmed) as JsonRpcRequest;
      } catch {
        sendJson({ id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }
      if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') {
        sendJson({ id: msg?.id ?? null, error: { code: -32600, message: 'Invalid Request' } });
        return;
      }
      const method = msg.method;
      const reqId = msg.id;
      const job = requestChain.then(async () => {
        if (finished) return;
        try {
          const result = await handleMethod(method, msg.params);
          if (reqId !== undefined) {
            io.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: reqId, result })}\n`);
          }
        } catch (error) {
          const code = typeof (error as { rpcCode?: unknown })?.rpcCode === 'number' ? (error as { rpcCode: number }).rpcCode : -32000;
          const message = error instanceof Error ? error.message : String(error);
          if (reqId !== undefined) {
            io.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: reqId, error: { code, message } })}\n`);
          }
        }
      });
      requestChain = job.catch(() => undefined);
      inFlight.add(job);
      void job.finally(() => {
        inFlight.delete(job);
        if (method === 'shutdown') void finish();
      });
    });

    rl.once('close', () => {
      void finish();
    });
  });
}
