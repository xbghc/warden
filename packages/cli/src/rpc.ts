import { randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import readline from 'node:readline';
import {
  AcpReadinessCheck,
  DataDirectoryWatcher,
  ReviewFileWatcher,
  RunStore,
  TaskStore,
  acceptPersistedCandidate,
  acpErrorMessage,
  branchMismatchMessage,
  checkedOut,
  commentOnPersistedCandidate,
  dataDirectory,
  drawPlan,
  editsFilePath,
  executeCandidateTurn,
  extractCommentSnippet,
  flushPersistedQueuedComments,
  highlightStep,
  loadPlan,
  planTask,
  previewEdits,
  previewEditsSettled,
  previewSignature,
  rasterize,
  readEditList,
  rejectPersistedCandidate,
  removePersistedQueuedComment,
  resolveCandidateSelector,
  resolveInRoot,
  startStaleRevisionIfReview,
  stopPersistedTask,
  WardenError,
} from '@warden/engine';
import type { AcpProfile, AcpSession, ApiSession, PersistedCandidateState, PersistedTaskRun, ReviewCommentInput } from '@warden/engine';
import { DiagnosticLog, findTodos } from '@warden/shared';
import type { PlanProblem, PlanStep, Task } from '@warden/shared';
import type { ParsedCliArgs } from './args.js';
import {
  loadCliConfig,
  resolveAcpProfile,
  resolveApiTargetFromConfig,
  resolveModelProviderFromConfig,
  resolveMultiRunCandidateSpecs,
  type CliConfig,
  type LoadCliConfigOptions,
} from './config.js';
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

/** Lines count from 1. */
export interface RpcPlan {
  file: string;
  steps: Pick<PlanStep, 'id' | 'label' | 'done' | 'after' | 'ranges'>[];
  problems: PlanProblem[];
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

interface LocalRpcTurn {
  taskId: string;
  runId: string;
  token: string;
  abort: AbortController;
  stopping: boolean;
  session?: AcpSession | ApiSession;
  promise: Promise<unknown>;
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

  const dir = dataDirectory(args.cwd, io.env ?? process.env);
  const store = new TaskStore(args.cwd, dir, log);
  const runs = new RunStore(args.cwd, dir, log);
  let config: CliConfig = await loadCliConfig(configOpts);
  let multiRunPreference = Boolean(args.multi && config.multiRunAgents.length > 0);
  let branch: string | null = (await checkedOut(args.cwd)).branch;
  let headWatcher: { directory: string; watcher: FSWatcher } | undefined;
  let closed = false;

  const localTurns = new Map<string, LocalRpcTurn>();
  const turnKey = (taskId: string, runId: string) => `${taskId}:${runId}`;
  const isLocallyActive = (taskId: string) => (runId: string, token?: string) => {
    const local = localTurns.get(turnKey(taskId, runId));
    return Boolean(local && (!token || local.token === token));
  };

  const rpcPreviewSignatures = new Map<string, string>();
  let reconcilingDisk = false;
  let reconcileDiskQueued = false;
  let triggerDiskReconcile = () => {};
  const reviewWatcher = new ReviewFileWatcher(() => triggerDiskReconcile());

  const sendJson = (payload: Record<string, unknown>) => {
    if (closed) return;
    io.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
  };

  let broadcastTimer: ReturnType<typeof setTimeout> | undefined;
  let broadcasting = false;
  let broadcastQueued = false;
  let activeRpcRequests = 0;
  let deferredBroadcast = false;
  let stateVersion = 0;

  const scheduleBroadcast = (bumpVersion = true) => {
    if (bumpVersion) stateVersion++;
    if (closed) return;
    if (activeRpcRequests > 0) {
      deferredBroadcast = true;
      return;
    }
    if (broadcasting) {
      broadcastQueued = true;
      return;
    }
    if (broadcastTimer) return;
    broadcastTimer = setTimeout(() => {
      broadcastTimer = undefined;
      if (activeRpcRequests > 0) {
        deferredBroadcast = true;
        return;
      }
      void emitStateNow();
    }, 15);
  };

  const reconcileLocalTurnsWithDisk = async () => {
    if (closed || localTurns.size === 0) return;
    const byTask = new Map<string, LocalRpcTurn[]>();
    for (const item of localTurns.values()) {
      if (item.stopping) continue;
      const list = byTask.get(item.taskId) ?? [];
      list.push(item);
      byTask.set(item.taskId, list);
    }
    for (const [taskId, turns] of byTask) {
      const latest = await runs.load(taskId).catch(() => undefined);
      for (const turn of turns) {
        const cand = latest?.candidates.find((c) => c.runId === turn.runId);
        if (!latest || cand?.phase !== 'running' || (cand.worker && cand.worker.token !== turn.token)) {
          turn.stopping = true;
          turn.abort.abort('stopped');
        }
      }
    }
  };

  const dataWatcher = new DataDirectoryWatcher(dir, () => {
    void reconcileLocalTurnsWithDisk();
    void syncRpcReviewWatcher();
    reviewWatcher.poke();
    scheduleBroadcast();
  });
  await dataWatcher.start();

  const startLocalTurn = (taskId: string, runId: string, token: string) => {
    if (closed) return;
    const abort = new AbortController();
    const key = turnKey(taskId, runId);
    const entry: LocalRpcTurn = {
      taskId,
      runId,
      token,
      abort,
      stopping: false,
      promise: Promise.resolve(),
    };
    entry.promise = executeCandidateTurn({
      folder: args.cwd,
      taskId,
      runId,
      token,
      tasks: store,
      runs,
      resolveProfile: (profileId) => resolveAcpProfile(config, profileId ?? args.profileId),
      resolveModelProvider: (providerId) => resolveModelProviderFromConfig(config, providerId),
      env: io.env ?? process.env,
      allowedTools: () => config.allowedTools,
      ...(io.client ? { client: io.client } : {}),
      signal: abort.signal,
      log,
      onChanged: () => scheduleBroadcast(),
      onSessionChange: (session) => {
        entry.session = session;
        scheduleBroadcast();
      },
      onSubmissionReady: () => {
        void syncRpcReviewWatcher();
        reviewWatcher.poke();
        scheduleBroadcast();
      },
    }).finally(() => {
      if (localTurns.get(key) === entry) localTurns.delete(key);
      void syncRpcReviewWatcher();
      scheduleBroadcast();
    });
    localTurns.set(key, entry);
    scheduleBroadcast();
  };

  /** The last picture. Moving the cursor marks another step in it without running D2 again. */
  let planPicture: { key: string; svg: string } | undefined;

  let profileResolutionError: string | undefined;

  const abortLocalTurns = async (taskId: string, runId?: string, reason: 'stopped' | 'shutdown' = 'stopped') => {
    const matching = [...localTurns.values()].filter((item) => item.taskId === taskId && (!runId || item.runId === runId));
    for (const item of matching) {
      item.stopping = true;
      item.abort.abort(reason);
    }
    if (matching.length > 0) scheduleBroadcast();
    await Promise.allSettled(matching.map((item) => item.promise));
  };

  const canRunCandidateTarget = (cand: PersistedCandidateState, passive: boolean): boolean => {
    if (cand.target.kind === 'anthropic') {
      try {
        resolveModelProviderFromConfig(config, cand.target.providerId ?? 'anthropic');
        return true;
      } catch {
        return false;
      }
    }
    try {
      resolveAcpProfile(config, cand.target.profileId ?? args.profileId);
    } catch {
      return false;
    }
    if (passive && effectiveChannel() === 'acp') {
      const st = readinessCheck.snapshot().status;
      if (st === 'error' || st === 'authentication_required' || profileResolutionError !== undefined) {
        return false;
      }
    }
    return true;
  };

  const validateCandidateTarget = (cand: PersistedCandidateState): void => {
    if (cand.target.kind === 'acp') {
      resolveAcpProfile(config, cand.target.profileId ?? args.profileId);
    } else {
      resolveModelProviderFromConfig(config, cand.target.providerId ?? 'anthropic');
    }
  };

  const flushQueuedForTask = async (taskId: string) => {
    if (closed) return;
    const flushed = await flushPersistedQueuedComments({
      folder: args.cwd,
      tasks: store,
      runs,
      taskId,
      spawning: false,
      canStart: (cand) => !closed && canRunCandidateTarget(cand, true),
    });
    for (const item of flushed) {
      startLocalTurn(taskId, item.runId, item.token);
    }
  };

  const syncRpcReviewWatcher = async () => {
    if (closed) return;
    const paths = new Set<string>();
    const { tasks } = await store.load().catch(() => ({ tasks: [] as Task[] }));
    for (const task of tasks) {
      if (task.status !== 'open' || !onBranch(task, branch)) continue;
      const run = await runs.load(task.id).catch(() => undefined);
      if (!run) continue;
      for (const cand of run.candidates) {
        if (cand.phase !== 'review') continue;
        const list = await readEditList(editsFilePath(dir, task.id, run.multi, cand.runId)).catch(() => undefined);
        if (!list) continue;
        for (const record of list.records) {
          paths.add(record.path);
        }
      }
    }
    await reviewWatcher.sync(args.cwd, paths);
  };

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
      if (activeRpcRequests > 0) {
        deferredBroadcast = true;
      } else if (versionAtStart === stateVersion) {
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
        if (task.status === 'open' && onBranch(task, branch)) {
          await flushQueuedForTask(task.id);
        }
      }
      await syncRpcReviewWatcher();
      // Branch checkouts refresh previews without firing automatic conflict re-proposals.
      scheduleBroadcast();
    }
  };

  const startReadinessCheck = () => {
    if (effectiveChannel() !== 'acp') {
      profileResolutionError = undefined;
      void readinessCheck.reset().catch(() => undefined);
      return;
    }
    let profile: AcpProfile;
    try {
      profile = resolveAcpProfile(config, args.profileId);
      profileResolutionError = undefined;
    } catch (error) {
      profileResolutionError = error instanceof Error ? error.message : String(error);
      void readinessCheck.reset().catch(() => undefined);
      scheduleBroadcast();
      return;
    }
    void readinessCheck.check(profile, args.cwd).catch(() => undefined);
  };

  const candidateStatus = (
    taskId: string,
    cand: PersistedCandidateState,
  ): { status: Exclude<RpcCardStatus, 'applied'>; statusLabel: string; canStop: boolean } => {
    if (cand.phase === 'review') return { status: 'review', statusLabel: 'Ready for Review', canStop: false };
    if (cand.phase === 'running') {
      const local = localTurns.get(turnKey(taskId, cand.runId));
      const sessionStatus = local?.session?.currentStatus();
      if (local?.stopping || sessionStatus === 'cancelling') {
        return { status: 'stopping', statusLabel: 'Stopping…', canStop: false };
      }
      const base =
        local && (sessionStatus === 'connecting' || sessionStatus === 'disconnected' || !local.session) ? 'Connecting…' : 'Reading files & proposing edits…';
      const queued = cand.queuedComments.length;
      return {
        status: 'running',
        statusLabel: queued > 0 ? `${base} · ${queued} queued ${queued === 1 ? 'comment' : 'comments'}` : base,
        canStop: true,
      };
    }
    if (cand.phase === 'failed') return { status: 'failed', statusLabel: 'Failed', canStop: false };
    if (cand.phase === 'no_submission') return { status: 'no_submission', statusLabel: 'No Submission', canStop: false };
    if (cand.phase === 'rejected') return { status: 'rejected', statusLabel: 'Rejected', canStop: false };
    if (cand.phase === 'stopped') return { status: 'stopped', statusLabel: 'Stopped', canStop: false };
    return { status: 'idle', statusLabel: 'Inactive', canStop: false };
  };

  const previewEditFile = async (editsFile: string, submissionId?: string): Promise<{ files: RpcFilePreview[]; notices: string[] }> => {
    const list = await readEditList(editsFile).catch(() => undefined);
    if (!list || list.records.length === 0) return { files: [], notices: [] };
    const preview = await previewEdits(args.cwd, list);
    if (submissionId && preview.failures.length === 0 && !rpcPreviewSignatures.has(submissionId)) {
      rpcPreviewSignatures.set(submissionId, previewSignature(preview));
    }
    const notices = preview.failures.map((row) => `Edit #${row.id} cannot be applied: ${row.reason}`);
    const files: RpcFilePreview[] = preview.files.map((file) => ({
      path: file.path,
      absolute: file.absolute,
      create: file.original === undefined,
      ...(file.original !== undefined ? { original: file.original } : {}),
      ...(file.proposed !== undefined ? { proposed: file.proposed } : {}),
      unifiedDiff:
        file.proposed !== undefined
          ? formatUnifiedDiff(file.path, file.original, file.proposed, { color: false })
          : `${file.path}: preview unavailable until stale edits are repaired.`,
    }));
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
    } else if (profileResolutionError) {
      readiness = { status: 'error', message: profileResolutionError };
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
        const defaultChannelLabel = task.agent.kind === 'anthropic' ? `${task.agent.providerLabel ?? 'Anthropic'} · ${task.agent.model}` : 'ACP';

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

        const run: PersistedTaskRun | undefined = await runs.loadReconciled(task.id, isLocallyActive(task.id)).catch(() => undefined);
        if (!run) {
          const fallbackFile = editsFilePath(dir, task.id, false, 'run-1');
          const fallbackPreview = await previewEditFile(fallbackFile);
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
          run.candidates.map(async (cand): Promise<RpcCandidateSnapshot> => {
            const { status, statusLabel, canStop } = candidateStatus(task.id, cand);
            const editsFile = editsFilePath(dir, task.id, run.multi, cand.runId);
            const preview = cand.phase === 'review' ? await previewEditFile(editsFile, cand.submission?.id) : { files: [], notices: [] };
            const summary =
              status === 'review'
                ? cand.submission?.summary
                : status === 'failed' || status === 'no_submission'
                  ? cand.detail
                  : status === 'rejected'
                    ? 'Result discarded.'
                    : status === 'stopped'
                      ? 'Stopped before submitting edits.'
                      : undefined;
            return {
              runId: cand.runId,
              label: cand.label,
              agentLabel: cand.agentLabel,
              ...(cand.promptNote ? { promptNote: cand.promptNote } : {}),
              status,
              statusLabel,
              ...(summary ? { summary } : {}),
              notices: preview.notices,
              files: preview.files,
              canStop,
              queuedComments: cand.queuedComments.length,
              queuedCommentItems: cand.queuedComments.map((item) => ({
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

        if (!run.multi) {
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

    await syncRpcReviewWatcher();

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
        const liveIds = new Set<string>();
        const activePairs: Array<{ task: Task; run: PersistedTaskRun; cand: PersistedCandidateState }> = [];

        for (const task of tasks) {
          if (task.status !== 'open' || !onBranch(task, activeBranch)) continue;
          const run = await runs.load(task.id).catch(() => undefined);
          if (!run) continue;
          for (const cand of run.candidates) {
            if (cand.phase === 'review' && cand.submission) {
              liveIds.add(cand.submission.id);
              activePairs.push({ task, run, cand });
            }
          }
        }
        for (const subId of rpcPreviewSignatures.keys()) {
          if (!liveIds.has(subId)) rpcPreviewSignatures.delete(subId);
        }
        await syncRpcReviewWatcher();

        let shouldBroadcast = false;
        for (const { task, run, cand } of activePairs) {
          if (closed || !cand.submission) continue;
          const subId = cand.submission.id;
          const editsFile = editsFilePath(dir, task.id, run.multi, cand.runId);
          const list = await readEditList(editsFile).catch(() => undefined);
          if (!list || list.records.length === 0) continue;
          const preview = await previewEditsSettled(args.cwd, list, 60);

          const headAfter = await checkedOut(args.cwd);
          if (headAfter.branch !== activeBranch || !onBranch(task, headAfter.branch)) {
            await observeBranch();
            continue;
          }

          if (preview.failures.length > 0) {
            if (!canRunCandidateTarget(cand, true)) {
              continue;
            }
            rpcPreviewSignatures.delete(subId);
            const started = await startStaleRevisionIfReview({
              folder: args.cwd,
              tasks: store,
              runs,
              taskId: task.id,
              runId: cand.runId,
              expectedSubmissionId: subId,
              failures: preview.failures,
              canStart: (c) => !closed && canRunCandidateTarget(c, true),
            });
            if (started.started) {
              log.write('info', 'rpc.review.auto_repropose.conflict', {
                task: task.id,
                run: cand.runId,
                submission: subId,
                failed: preview.failures.map((row) => row.id).join(','),
              });
              startLocalTurn(task.id, cand.runId, started.token);
              shouldBroadcast = true;
            }
            continue;
          }

          const sig = previewSignature(preview);
          const prevSig = rpcPreviewSignatures.get(subId);
          rpcPreviewSignatures.set(subId, sig);
          if (prevSig !== undefined && prevSig !== sig) {
            shouldBroadcast = true;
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
    dataWatcher.close();
    reviewWatcher.close();
    if (broadcastTimer) clearTimeout(broadcastTimer);
    headWatcher?.watcher.close();
    headWatcher = undefined;
    await readinessCheck.close().catch(() => undefined);
    const active = [...localTurns.values()];
    for (const item of active) {
      item.stopping = true;
      item.abort.abort('shutdown');
    }
    await Promise.allSettled(active.map((item) => item.promise));
  };

  const handleMethod = async (method: string, rawParams: unknown, planFile?: string): Promise<unknown> => {
    if (closed && method !== 'shutdown') {
      throw new Error('RPC server is shutting down.');
    }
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
        const initialTitle = optStr('initialTitle', 200);
        const useMulti = typeof params.multi === 'boolean' ? params.multi : multiRunPreference && config.multiRunAgents.length > 0;
        if (useMulti && config.multiRunAgents.length === 0) {
          throw new Error(`No Multi-Run agents are configured in ${config.source}.`);
        }

        const nowIso = new Date().toISOString();
        let candidates: PersistedCandidateState[];
        let taskAgent: Task['agent'];

        if (useMulti) {
          const specs = resolveMultiRunCandidateSpecs(config, { model: args.model });
          candidates = specs.map((spec) => {
            const token = randomUUID();
            return {
              runId: spec.runId,
              label: spec.label,
              agentLabel: spec.agentLabel,
              ...(spec.promptNote ? { promptNote: spec.promptNote } : {}),
              target: spec.target,
              phase: 'running',
              updatedAt: nowIso,
              worker: { pid: process.pid, startedAt: nowIso, token },
              queuedComments: [],
            };
          });
          const allApi = candidates.every((c) => c.target.kind === 'anthropic');
          const firstApi = allApi ? (candidates[0]!.target as Extract<PersistedCandidateState['target'], { kind: 'anthropic' }>) : undefined;
          taskAgent = firstApi
            ? {
                kind: 'anthropic',
                model: firstApi.model,
                ...(firstApi.providerId ? { providerId: firstApi.providerId, providerLabel: config.modelProviders[firstApi.providerId]?.name } : {}),
              }
            : { kind: 'acp' };
        } else if (effectiveChannel() === 'anthropic') {
          const apiTarget = resolveApiTargetFromConfig(config, { providerId: args.providerId, model: args.model });
          const token = randomUUID();
          taskAgent = {
            kind: 'anthropic',
            model: apiTarget.model,
            ...(apiTarget.provider.id !== 'anthropic' ? { providerId: apiTarget.provider.id, providerLabel: apiTarget.provider.name } : {}),
          };
          candidates = [
            {
              runId: 'run-1',
              label: '#1',
              agentLabel: apiTarget.agentLabel,
              target: {
                kind: 'anthropic',
                model: apiTarget.model,
                ...(apiTarget.provider.id !== 'anthropic' ? { providerId: apiTarget.provider.id } : {}),
              },
              phase: 'running',
              updatedAt: nowIso,
              worker: { pid: process.pid, startedAt: nowIso, token },
              queuedComments: [],
            },
          ];
        } else {
          const profile = resolveAcpProfile(config, args.profileId);
          const token = randomUUID();
          taskAgent = { kind: 'acp' };
          candidates = [
            {
              runId: 'run-1',
              label: profile.label,
              agentLabel: profile.label,
              target: { kind: 'acp', profileId: profile.id },
              phase: 'running',
              updatedAt: nowIso,
              worker: { pid: process.pid, startedAt: nowIso, token },
              queuedComments: [],
            },
          ];
        }

        const current = await checkedOut(args.cwd);
        branch = current.branch;
        const task = await store.create({
          title: deriveTitle(prompt, explicitTitle ?? initialTitle),
          agent: taskAgent,
          branch: current.branch,
        });
        await runs.create({
          schemaVersion: 1,
          taskId: task.id,
          prompt,
          ...(planFile ? { planFile } : {}),
          multi: useMulti,
          ...(explicitTitle !== undefined ? { named: true, userRenamed: true } : {}),
          candidates,
        });
        for (const cand of candidates) {
          startLocalTurn(task.id, cand.runId, cand.worker!.token);
        }
        return { taskId: task.id, title: task.title, multi: useMulti };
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
        const fallbackTitle = (todo.text || `${todo.marker} in ${resolved.relative}`).slice(0, 120);
        const rawLine = (lines[todo.line] ?? '').trim();
        const prompt = `Propose edits that implement the ${todo.marker} comment at ${resolved.relative}:${todo.line + 1} and remove the comment:\n\n${rawLine}`;
        return handleMethod('createTask', {
          prompt,
          initialTitle: fallbackTitle,
          ...(typeof params.title === 'string' ? { title: params.title } : {}),
          ...(typeof params.multi === 'boolean' ? { multi: params.multi } : {}),
        });
      }
      case 'readPlan': {
        const plan = await loadPlan(args.cwd, str('file', 4_000));
        return {
          file: plan.file,
          steps: plan.steps.map(({ id, label, done, after, ranges }) => ({
            id,
            label,
            done,
            after,
            ranges: ranges.map(([first, last]): [number, number] => [first + 1, last + 1]),
          })),
          problems: plan.problems.map((problem) => ({ ...problem, line: problem.line + 1 })),
        } satisfies RpcPlan;
      }
      case 'drawPlan': {
        const pixels = (key: string) => {
          const value = params[key];
          if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 10_000) throw new Error(`Invalid parameter "${key}".`);
          return value;
        };
        const size = { width: pixels('width'), height: pixels('height') };
        const step = optStr('step', 4_000);
        const dark = params.dark === true;
        const env = io.env ?? process.env;
        const plan = await loadPlan(args.cwd, str('file', 4_000));
        const key = JSON.stringify([plan.file, dark, plan.text]);
        if (planPicture?.key !== key) planPicture = { key, svg: await drawPlan(plan, { folder: args.cwd, env, dark }) };
        const svg = step ? highlightStep(planPicture.svg, step) : planPicture.svg;
        const png = await rasterize(svg, size, { folder: args.cwd, env });
        // The first chunk of a PNG holds its size; the picture keeps its shape inside the size asked for.
        return { png: png.toString('base64'), width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
      }
      case 'startPlanStep': {
        const task = planTask(await loadPlan(args.cwd, str('file', 4_000)), str('step', 4_000));
        return handleMethod(
          'createTask',
          { prompt: task.prompt, title: task.title, ...(typeof params.multi === 'boolean' ? { multi: params.multi } : {}) },
          task.planFile,
        );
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
        const outcome = await acceptPersistedCandidate({
          folder: args.cwd,
          taskId,
          runSelector: runId,
          validateRevisionTarget: validateCandidateTarget,
          tasks: store,
          runs,
          log,
        });
        if (outcome.applied) {
          await abortLocalTurns(taskId);
          void syncRpcReviewWatcher();
          reviewWatcher.poke();
          scheduleBroadcast();
          return { applied: true, files: outcome.files };
        }
        startLocalTurn(taskId, outcome.runId, outcome.token);
        scheduleBroadcast();
        return { applied: false, stale: outcome.failures };
      }
      case 'rejectEdits': {
        const taskId = str('taskId');
        const runId = optStr('runId', 100);
        await observeBranch();
        const outcome = await rejectPersistedCandidate({
          folder: args.cwd,
          taskId,
          runSelector: runId,
          tasks: store,
          runs,
        });
        await abortLocalTurns(taskId, outcome.rejectedRunId);
        void syncRpcReviewWatcher();
        scheduleBroadcast();
        return { ok: true, taskDeleted: outcome.deleteTask };
      }
      case 'submitComment': {
        const taskId = str('taskId');
        const runSelector = optStr('runId', 100);
        const rawFilePath = str('path', 4_000);
        const body = str('body', 20_000);
        const side = params.side === 'current' ? 'current' : 'proposed';
        const startLine = typeof params.startLine === 'number' && Number.isInteger(params.startLine) && params.startLine >= 1 ? params.startLine : 1;
        const endLine = typeof params.endLine === 'number' && Number.isInteger(params.endLine) && params.endLine >= startLine ? params.endLine : startLine;

        await observeBranch();
        const task = await store.task(taskId);
        const blocked = branchMismatchMessage(task, branch);
        if (blocked) throw new Error(blocked);
        const run = await runs.loadReconciled(taskId, isLocallyActive(taskId));
        if (!run) throw new Error('This candidate session is no longer active.');
        const targetCand = resolveCandidateSelector(run.candidates, runSelector, false);

        const editsFile = editsFilePath(dir, taskId, run.multi, targetCand.runId);
        const resolved = await resolveInRoot(args.cwd, rawFilePath);
        const normalizedPath = resolved.relative;
        let sourceText = '';
        if (side === 'proposed') {
          const list = await readEditList(editsFile).catch(() => undefined);
          const preview = list ? await previewEdits(args.cwd, list).catch(() => undefined) : undefined;
          sourceText = preview?.files.find((f) => f.path === normalizedPath)?.proposed ?? '';
        } else {
          sourceText = await readFile(resolved.absolute, 'utf8').catch(() => '');
        }
        const comment: ReviewCommentInput = {
          id: randomUUID(),
          path: normalizedPath,
          startLine,
          endLine,
          side,
          snippet: extractCommentSnippet(sourceText, startLine, endLine),
          body,
        };

        const outcome = await commentOnPersistedCandidate({
          folder: args.cwd,
          taskId,
          runSelector: targetCand.runId,
          comment,
          isLocallyActive: isLocallyActive(taskId),
          validateRevisionTarget: validateCandidateTarget,
          tasks: store,
          runs,
        });
        if (outcome.status === 'started') {
          startLocalTurn(taskId, outcome.runId, outcome.token);
          return { status: 'sent', commentId: comment.id };
        }
        scheduleBroadcast();
        return { status: 'queued', commentId: outcome.commentId };
      }
      case 'deleteQueuedComment': {
        const taskId = str('taskId');
        const runSelector = optStr('runId', 100);
        const commentId = str('commentId');
        let removed = false;
        if (runSelector) {
          removed = await removePersistedQueuedComment(runs, taskId, commentId, runSelector);
        } else {
          const run = await runs.load(taskId);
          for (const cand of run?.candidates ?? []) {
            if (await removePersistedQueuedComment(runs, taskId, commentId, cand.runId)) {
              removed = true;
              break;
            }
          }
        }
        if (removed) scheduleBroadcast();
        return { removed };
      }
      case 'stopTask': {
        const taskId = str('taskId');
        const runId = optStr('runId', 100);
        const stopped = await stopPersistedTask(runs, taskId, runId);
        for (const stoppedRunId of stopped.stoppedRuns) {
          await abortLocalTurns(taskId, stoppedRunId);
        }
        scheduleBroadcast();
        return { ok: true };
      }
      case 'deleteTask': {
        const taskId = str('taskId');
        await stopPersistedTask(runs, taskId).catch(() => undefined);
        await abortLocalTurns(taskId);
        await store.remove(taskId).catch((error) => {
          if (error instanceof WardenError && error.code === 'task_not_found') return;
          throw error;
        });
        await runs.remove(taskId);
        void syncRpcReviewWatcher();
        scheduleBroadcast();
        return { ok: true };
      }
      case 'renameTask': {
        const taskId = str('taskId');
        const title = str('title', 200);
        const renamed = await store.rename(taskId, title);
        await runs.changeIfExists(taskId, (run) => {
          run.userRenamed = true;
          run.named = true;
          return { save: true, value: true };
        });
        for (const item of localTurns.values()) {
          if (item.taskId === taskId) item.session?.retitle(renamed.title);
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
        await flushQueuedForTask(taskId);
        await syncRpcReviewWatcher();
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
    let stdinClosed = false;

    const cleanupSignals = () => {
      process.off('SIGINT', onTerminateSignal);
      process.off('SIGTERM', onTerminateSignal);
    };

    const finish = async (immediateShutdown: boolean) => {
      if (finished) return;
      finished = true;
      cleanupSignals();
      rl.close();
      if (immediateShutdown) {
        await shutdownAll();
        await Promise.allSettled([...inFlight]);
      } else {
        await requestChain;
        await Promise.allSettled([...inFlight]);
        await shutdownAll();
      }
      resolve(0);
    };

    const onTerminateSignal = () => {
      void finish(true);
    };
    process.on('SIGINT', onTerminateSignal);
    process.on('SIGTERM', onTerminateSignal);

    let requestChain: Promise<void> = Promise.resolve();

    rl.on('line', (line) => {
      if (stdinClosed || finished || closed) return;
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
        if (closed) return;
        activeRpcRequests++;
        if (broadcastTimer) {
          clearTimeout(broadcastTimer);
          broadcastTimer = undefined;
          deferredBroadcast = true;
        }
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
        } finally {
          activeRpcRequests--;
          if (activeRpcRequests === 0 && deferredBroadcast && !closed) {
            deferredBroadcast = false;
            scheduleBroadcast(false);
          }
        }
      });
      requestChain = job.catch(() => undefined);
      inFlight.add(job);
      void job.finally(() => {
        inFlight.delete(job);
        if (method === 'shutdown') void finish(true);
      });
    });

    rl.once('close', () => {
      stdinClosed = true;
      void finish(false);
    });
  });
}
