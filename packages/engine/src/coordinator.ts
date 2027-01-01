import { randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import { DiagnosticLog, diagnosticError, emptyEditList } from '@warden/shared';
import type { AcpBinding, EditFailure, Task } from '@warden/shared';
import { resolveAcpBinding, validateAcpBinding } from './acp/binding.js';
import type { AcpProfile, ModelProviderConfig } from './acp/contracts.js';
import { acpErrorMessage } from './acp/diagnostics.js';
import { composeSlotPrompt } from './acp/profiles.js';
import { AcpSession } from './acp/session.js';
import { checkedOut } from './branch.js';
import { ApiSession } from './edits/api-session.js';
import { EDIT_INSTRUCTIONS, buildRevisionPrompt } from './edits/instructions.js';
import { EditToolServer } from './edits/mcp.js';
import { readEditList } from './edits/preview.js';
import { formatReviewComments, type ReviewCommentInput } from './edits/review-comments-format.js';
import { EditSession, applyEditList, fileEditStore, type EditSubmission } from './edits/session.js';
import { WardenError } from './errors.js';
import { processExited } from './liveness.js';
import { withFileLock } from './lock.js';
import {
  editsFilePath,
  registerActiveWorkerToken,
  unregisterActiveWorkerToken,
  type PersistedCandidateState,
  type PersistedPendingRevision,
  type PersistedSubmissionMeta,
  type PersistedWorkerOwner,
  type RunStore,
} from './runs.js';
import type { TaskStore } from './tasks.js';

const POST_SUBMIT_SETTLE_MS = 250;
const EXTERNAL_STOP_POLL_MS = 200;

/**
 * Signals a dedicated detached POSIX `warden __worker` process. Shared host processes (VS Code
 * Extension Host, `warden rpc`, `warden --multi --wait`) and Windows workers are never sent OS
 * `SIGTERM` (`TerminateProcess` on Win32); instead, their in-flight `executeCandidateTurn` observes
 * the `RunStore` transition and aborts its local `AbortController` so spawned ACP subprocesses close
 * cleanly without terminating the host.
 */
export function signalForeignWorker(worker: PersistedWorkerOwner | undefined): void {
  if (!worker?.detached || process.platform === 'win32' || worker.pid === process.pid || worker.pid <= 0) {
    return;
  }
  if (processExited(worker.pid, worker.startedAt)) return;
  try {
    process.kill(worker.pid, 'SIGTERM');
  } catch {
    // Process already exited or belongs to another session.
  }
}

export function branchMismatchMessage(task: Task, currentBranch: string | null): string | undefined {
  if (task.branch === null || task.branch === currentBranch) return undefined;
  return `Check out ${task.branch} to continue this task, or move the task to the current branch.`;
}

function isTaskNotFound(error: unknown): boolean {
  return error instanceof WardenError && error.code === 'task_not_found';
}

export interface ExecuteCandidateTurnOptions {
  folder: string;
  taskId: string;
  runId: string;
  token: string;
  tasks: TaskStore;
  runs: RunStore;
  resolveProfile(profileId?: string): AcpProfile;
  resolveModelProvider?(providerId?: string): ModelProviderConfig;
  env?: NodeJS.ProcessEnv;
  allowedTools(): readonly string[];
  client?(): Anthropic;
  signal?: AbortSignal;
  log?: DiagnosticLog;
  onChanged?(): void;
  onFileActivity?(event: { action: 'inspecting' | 'editing' | 'removed'; path?: string; editCount: number }): void;
  onSessionChange?(session: AcpSession | ApiSession | undefined): void;
  onMcpUnconnected?(binding: AcpBinding, runLabel: string): void;
  onCommentsFlushed?(commentIds: string[]): void;
  onSubmissionReady?(submission: EditSubmission): void;
  onConnectionFailed?(profile: AcpProfile, message: string): void;
}

export type CandidateTurnOutcome =
  | { outcome: 'review'; submission: EditSubmission }
  | { outcome: 'stopped' }
  | { outcome: 'no_submission'; detail: string }
  | { outcome: 'failed'; error: string };

/**
 * Executes one stateless proposal or revision turn for a candidate slot, persisting its outcome in
 * `RunStore` and closing its agent session immediately on completion. If inline review comments
 * were queued while the turn was running on the checked-out branch, automatically chains into a
 * fresh stateless revision turn before finishing.
 */
export async function executeCandidateTurn(options: ExecuteCandidateTurnOptions): Promise<CandidateTurnOutcome> {
  const { folder, taskId, runId, token, tasks, runs, signal } = options;
  const log = options.log ?? new DiagnosticLog();
  registerActiveWorkerToken(token);

  const turnAbort = new AbortController();
  const forwardCallerAbort = () => {
    if (!turnAbort.signal.aborted) {
      turnAbort.abort(signal?.reason ?? 'stopped');
    }
  };
  if (signal?.aborted) {
    forwardCallerAbort();
  } else {
    signal?.addEventListener('abort', forwardCallerAbort, { once: true });
  }

  let checkingExternal = false;
  const checkExternalCancellation = () => {
    if (checkingExternal || turnAbort.signal.aborted) return;
    checkingExternal = true;
    void runs
      .load(taskId)
      .then((latest) => {
        if (turnAbort.signal.aborted) return;
        const cand = latest?.candidates.find((row) => row.runId === runId);
        if (!latest || cand?.phase !== 'running' || (cand.worker && cand.worker.token !== token)) {
          turnAbort.abort('external_stop');
        }
      })
      .catch(() => undefined)
      .finally(() => {
        checkingExternal = false;
      });
  };

  let runFileWatcher: FSWatcher | undefined;
  const expectedRunFilename = `${taskId}.json`;
  try {
    runFileWatcher = watch(runs.runsDirectory, (_event, filename) => {
      if (!filename || filename === expectedRunFilename) {
        checkExternalCancellation();
      }
    });
    runFileWatcher.on('error', () => {
      runFileWatcher?.close();
      runFileWatcher = undefined;
    });
  } catch {
    // Polling timer below still detects external cancellation if directory watch is unavailable.
  }
  const pollTimer = setInterval(checkExternalCancellation, EXTERNAL_STOP_POLL_MS);
  pollTimer.unref?.();

  try {
    return await runCandidateTurnLoop({
      ...options,
      folder,
      taskId,
      runId,
      token,
      tasks,
      runs,
      callerSignal: signal,
      signal: turnAbort.signal,
      log,
    });
  } finally {
    clearInterval(pollTimer);
    runFileWatcher?.close();
    signal?.removeEventListener('abort', forwardCallerAbort);
    unregisterActiveWorkerToken(token);
  }
}

async function finalizeAbortedCandidate(
  runs: RunStore,
  taskId: string,
  runId: string,
  token: string,
  callerSignal: AbortSignal | undefined,
): Promise<CandidateTurnOutcome> {
  if (callerSignal?.aborted && callerSignal.reason === 'shutdown') {
    const message = 'The agent turn was interrupted before submitting edits.';
    const recorded = await markCandidateFailedIfOwned(runs, taskId, runId, token, message);
    return recorded ? { outcome: 'failed', error: message } : { outcome: 'stopped' };
  }
  await markCandidateStoppedIfOwned(runs, taskId, runId, token);
  return { outcome: 'stopped' };
}

async function runCandidateTurnLoop(
  options: ExecuteCandidateTurnOptions & { log: DiagnosticLog; callerSignal: AbortSignal | undefined; signal: AbortSignal },
): Promise<CandidateTurnOutcome> {
  const { folder, taskId, runId, token, tasks, runs, callerSignal, signal, log } = options;

  for (;;) {
    if (signal.aborted) {
      const out = await finalizeAbortedCandidate(runs, taskId, runId, token, callerSignal);
      options.onChanged?.();
      return out;
    }

    type ClaimedTurn = {
      prompt: string;
      planFile?: string;
      multi: boolean;
      cand: PersistedCandidateState;
      pendingRevision?: PersistedPendingRevision;
    };

    let claimed: ClaimedTurn | undefined;
    try {
      claimed = await runs.changeIfExists<ClaimedTurn | undefined>(taskId, (run) => {
        const cand = run.candidates.find((row) => row.runId === runId);
        if (cand?.phase !== 'running' || (cand.worker && cand.worker.token !== token)) {
          return { save: false, value: undefined };
        }
        const nowIso = new Date().toISOString();
        cand.worker = {
          pid: process.pid,
          startedAt: cand.worker?.startedAt ?? nowIso,
          token,
          ...(cand.worker?.detached ? { detached: true } : {}),
        };
        cand.updatedAt = nowIso;
        const pendingRevision = cand.pendingRevision;
        cand.pendingRevision = undefined;
        return {
          save: true,
          value: {
            prompt: run.prompt,
            planFile: run.planFile,
            multi: run.multi,
            cand: { ...cand },
            pendingRevision,
          },
        };
      });
    } catch (error) {
      const errMsg = acpErrorMessage(error);
      log.write('error', 'task.turn.claim_failed', { task: taskId, run: runId, ...diagnosticError(error) });
      return { outcome: 'failed', error: errMsg };
    }

    if (!claimed) return { outcome: 'stopped' };

    let session: AcpSession | ApiSession | undefined;
    let tools: EditToolServer | undefined;
    let capturedSubmission: EditSubmission | undefined;
    let postSubmitTimer: ReturnType<typeof setTimeout> | undefined;
    let titleQueue: Promise<void> = Promise.resolve();
    let turnError: string | undefined;
    let lastReply = '';

    const onAbort = () => {
      void session?.disconnect().catch(() => undefined);
    };
    signal.addEventListener('abort', onAbort, { once: true });

    try {
      if (signal.aborted) throw new Error('Stopped.');

      let task: Task;
      try {
        task = await tasks.task(taskId);
      } catch (error) {
        if (isTaskNotFound(error)) {
          await markCandidateStoppedIfOwned(runs, taskId, runId, token);
          await runs.remove(taskId).catch(() => undefined);
          options.onChanged?.();
          return { outcome: 'stopped' };
        }
        throw error;
      }

      if (task.status === 'applied') {
        await markCandidateStoppedIfOwned(runs, taskId, runId, token);
        await runs.remove(taskId).catch(() => undefined);
        options.onChanged?.();
        return { outcome: 'stopped' };
      }

      const headNow = await checkedOut(folder);
      const blocked = branchMismatchMessage(task, headNow.branch);
      if (blocked) {
        // If a revision was scheduled just before a branch checkout, restore the prior submission
        // rather than destroying a waiting review across a branch switch.
        const restored = claimed.pendingRevision?.previousSubmission
          ? await restorePreviousSubmissionIfOwned(runs, taskId, runId, token, claimed.pendingRevision.previousSubmission)
          : false;
        if (restored) {
          options.onChanged?.();
          return { outcome: 'review', submission: { ...claimed.pendingRevision!.previousSubmission!, records: [] } };
        }
        await markCandidateFailedIfOwned(runs, taskId, runId, token, blocked);
        options.onChanged?.();
        return { outcome: 'failed', error: blocked };
      }

      const binding = await resolveAcpBinding(tasks, taskId);
      const editsFile = editsFilePath(tasks.directory, taskId, claimed.multi, runId);
      const instructions = EDIT_INSTRUCTIONS;
      const basePrompt = composeSlotPrompt(claimed.prompt, claimed.cand.promptNote);
      const existingList = (await readEditList(editsFile).catch(() => undefined)) ?? emptyEditList();
      let editCount = existingList.records.length;

      const turnPrompt = claimed.pendingRevision
        ? buildRevisionPrompt({
            originalPrompt: basePrompt,
            previousSummary: claimed.cand.previousSummary,
            currentList: existingList,
            comment: claimed.pendingRevision.comment,
            failures: claimed.pendingRevision.failures,
          })
        : basePrompt;

      const applyAgentTitle = (newTitle: string, fromSessionInfo = false) => {
        titleQueue = titleQueue
          .then(async () => {
            if (signal.aborted) return;
            const allowed = await runs.changeIfExists(taskId, (run) => {
              if (run.userRenamed) return { save: false, value: false };
              if (fromSessionInfo && run.named) return { save: false, value: false };
              if (run.namedByRunId && run.namedByRunId !== runId) return { save: false, value: false };
              run.named = true;
              run.namedByRunId = runId;
              return { save: true, value: true };
            });
            if (!allowed) return;
            const renamed = await tasks.rename(taskId, newTitle);
            binding.title = renamed.title;
            session?.retitle(renamed.title);
            options.onChanged?.();
          })
          .catch(() => undefined);
        return titleQueue;
      };

      const edits = new EditSession({
        root: folder,
        store: fileEditStore(editsFile),
        planFile: claimed.planFile,
        signal,
        log,
        titled: (newTitle) => applyAgentTitle(newTitle, false),
        editActivity: (event) => {
          editCount = event.count;
          if (event.action === 'editing') {
            options.onFileActivity?.({ action: 'editing', path: event.path, editCount });
          } else {
            options.onFileActivity?.({ action: 'removed', editCount });
          }
          options.onChanged?.();
        },
        submitted: async (submission) => {
          if (signal.aborted) return;
          capturedSubmission = submission;
          // Persist submission metadata immediately so an abrupt host crash during process teardown
          // can promote the saved proposal to review via RunStore.loadReconciled instead of losing it.
          await runs
            .changeIfExists(taskId, (run) => {
              const cand = run.candidates.find((row) => row.runId === runId);
              if (cand?.phase !== 'running' || (cand.worker && cand.worker.token !== token) || signal.aborted) {
                return { save: false, value: false };
              }
              cand.submission = {
                id: submission.id,
                summary: submission.summary,
                submittedAt: submission.submittedAt,
              };
              cand.previousSummary = submission.summary;
              cand.updatedAt = new Date().toISOString();
              return { save: true, value: true };
            })
            .catch(() => undefined);

          // If an ACP agent fails to finish its session/prompt turn promptly after submit returns,
          // disconnect it automatically so the turn completes statelessly without hanging.
          if (session instanceof AcpSession && !postSubmitTimer) {
            postSubmitTimer = setTimeout(() => {
              postSubmitTimer = undefined;
              void session?.disconnect().catch(() => undefined);
            }, POST_SUBMIT_SETTLE_MS);
            postSubmitTimer.unref?.();
          }
        },
      });

      const validate = async () => {
        if (signal.aborted) throw new Error('Stopped.');
        const head = await checkedOut(folder);
        const mismatch = branchMismatchMessage(task, head.branch);
        if (mismatch) throw new Error(mismatch);
        await validateAcpBinding(tasks, binding);
        const latestRun = await runs.load(taskId);
        const latestCand = latestRun?.candidates.find((row) => row.runId === runId);
        if (latestCand?.phase !== 'running' || (latestCand.worker && latestCand.worker.token !== token)) {
          throw new Error('Stopped.');
        }
      };

      if (claimed.cand.target.kind === 'anthropic') {
        const provider = options.resolveModelProvider?.(claimed.cand.target.providerId ?? 'anthropic');
        const apiSession = new ApiSession({
          binding,
          model: claimed.cand.target.model,
          ...(provider ? { provider } : {}),
          ...(options.env ? { env: options.env } : {}),
          edits,
          instructions,
          ...(options.client ? { client: options.client } : {}),
          validate,
          changed: () => options.onChanged?.(),
          fileActivity: (relativePath) => {
            options.onFileActivity?.({ action: 'inspecting', path: relativePath, editCount });
          },
          log,
        });
        session = apiSession;
        options.onSessionChange?.(apiSession);
        if (!signal.aborted) await apiSession.connect();
        if (!signal.aborted) await apiSession.send(turnPrompt);
        lastReply = apiSession.lastReply().trim();
      } else {
        const profile = options.resolveProfile(claimed.cand.target.profileId);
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
                log.write('warn', 'edits.mcp.unconnected', { task: taskId, run: runId });
                options.onMcpUnconnected?.(binding, claimed.cand.label);
              }
            },
          },
          allowedTools: options.allowedTools,
          changed: () => options.onChanged?.(),
          sessionTitle: (newTitle) => void applyAgentTitle(newTitle, true),
          fileActivity: (relativePath) => {
            options.onFileActivity?.({ action: 'inspecting', path: relativePath, editCount });
          },
          connectionFailed: (failedProfile, message) => {
            if (signal.aborted || capturedSubmission || message === 'Stopped.') return;
            options.onConnectionFailed?.(failedProfile, message);
          },
          log,
          report: (diagnostic) => log.write('error', 'acp.session.diagnostic', { diagnostic }),
        });
        session = acpSession;
        options.onSessionChange?.(acpSession);
        if (!signal.aborted) await acpSession.connect(profile);
        if (!signal.aborted && !capturedSubmission) await acpSession.send(turnPrompt);
        lastReply = acpSession.lastReply().trim();
      }
      await titleQueue;
    } catch (error) {
      if (!signal.aborted && !capturedSubmission) {
        turnError = session?.lastError() ?? acpErrorMessage(error);
        log.write('error', 'task.turn.failed', { task: taskId, run: runId, ...diagnosticError(error) });
      }
    } finally {
      if (postSubmitTimer) {
        clearTimeout(postSubmitTimer);
        postSubmitTimer = undefined;
      }
      signal.removeEventListener('abort', onAbort);
      options.onSessionChange?.(undefined);
      await session?.close().catch(() => undefined);
      await tools?.close().catch(() => undefined);
    }

    if (signal.aborted) {
      // If the host shut down AFTER the agent had already saved a valid submission, preserve the
      // submission in Ready for Review rather than discarding it; only user/external stops withdraw.
      const preserveOnShutdown = Boolean(capturedSubmission && callerSignal?.aborted && callerSignal.reason === 'shutdown');
      if (!preserveOnShutdown) {
        const out = await finalizeAbortedCandidate(runs, taskId, runId, token, callerSignal);
        const latestTask = await tasks.task(taskId).catch(() => undefined);
        if (!latestTask || latestTask.status === 'applied') {
          await runs.remove(taskId).catch(() => undefined);
        }
        options.onChanged?.();
        return out;
      }
    }

    if (capturedSubmission) {
      const submission = capturedSubmission;
      const currentHead = await checkedOut(folder);
      let latestTask: Task | undefined;
      try {
        latestTask = await tasks.task(taskId);
      } catch (error) {
        if (isTaskNotFound(error)) {
          await runs.remove(taskId).catch(() => undefined);
          return { outcome: 'stopped' };
        }
        // Transient lock contention on tasks.json must not discard an already-produced submission.
        latestTask = undefined;
      }
      if (latestTask?.status === 'applied') {
        await runs.remove(taskId).catch(() => undefined);
        return { outcome: 'stopped' };
      }
      const onTaskBranch = !latestTask || latestTask.branch === null || latestTask.branch === currentHead.branch;
      const shuttingDown = Boolean(callerSignal?.aborted && callerSignal.reason === 'shutdown');

      type PostSubmitStep = { kind: 'aborted' } | { kind: 'continue'; flushedIds: string[] } | { kind: 'review' };
      const nextStep = await runs.changeIfExists<PostSubmitStep>(taskId, (run) => {
        if (signal.aborted && !shuttingDown) {
          return { save: false, value: { kind: 'aborted' as const } };
        }
        const cand = run.candidates.find((row) => row.runId === runId);
        if (cand?.phase !== 'running' || (cand.worker && cand.worker.token !== token)) {
          return { save: false, value: { kind: 'aborted' as const } };
        }
        const nowIso = new Date().toISOString();
        const submissionMeta: PersistedSubmissionMeta = {
          id: submission.id,
          summary: submission.summary,
          submittedAt: submission.submittedAt,
        };
        if (!shuttingDown && onTaskBranch && cand.queuedComments.length > 0) {
          const batch = cand.queuedComments.splice(0);
          cand.submission = undefined;
          cand.previousSummary = submission.summary;
          cand.pendingRevision = {
            comment: formatReviewComments(batch),
            previousSubmission: submissionMeta,
          };
          cand.updatedAt = nowIso;
          return {
            save: true,
            value: { kind: 'continue' as const, flushedIds: batch.map((item) => item.id) },
          };
        }
        cand.phase = 'review';
        cand.worker = undefined;
        cand.submission = submissionMeta;
        cand.previousSummary = submission.summary;
        cand.pendingRevision = undefined;
        cand.detail = undefined;
        cand.updatedAt = nowIso;
        return { save: true, value: { kind: 'review' as const } };
      });

      if (!nextStep || nextStep.kind === 'aborted') {
        if (signal.aborted && !shuttingDown) {
          await markCandidateStoppedIfOwned(runs, taskId, runId, token);
        }
        options.onChanged?.();
        return { outcome: 'stopped' };
      }
      options.onSubmissionReady?.(submission);
      if (nextStep.kind === 'continue') {
        log.write('info', 'review.comments.flushed', { task: taskId, run: runId, submission: submission.id, comments: nextStep.flushedIds.length });
        options.onCommentsFlushed?.(nextStep.flushedIds);
        options.onChanged?.();
        continue;
      }
      options.onChanged?.();
      return { outcome: 'review', submission };
    }

    if (turnError) {
      const recorded = await markCandidateFailedIfOwned(runs, taskId, runId, token, turnError);
      options.onChanged?.();
      return recorded ? { outcome: 'failed', error: turnError } : { outcome: 'stopped' };
    }

    const noSubDetail = lastReply ? `The agent finished without submitting edits: ${lastReply.slice(0, 600)}` : 'The agent finished without submitting edits.';
    log.write('warn', 'task.turn.no_submission', { task: taskId, run: runId, replied: Boolean(lastReply) });
    const recorded = await runs.changeIfExists(taskId, (run) => {
      if (signal.aborted) return { save: false, value: false };
      const cand = run.candidates.find((row) => row.runId === runId);
      if (cand?.phase !== 'running' || (cand.worker && cand.worker.token !== token)) {
        return { save: false, value: false };
      }
      cand.phase = 'no_submission';
      cand.worker = undefined;
      cand.submission = undefined;
      cand.pendingRevision = undefined;
      cand.detail = noSubDetail;
      cand.queuedComments = [];
      cand.updatedAt = new Date().toISOString();
      return { save: true, value: true };
    });
    if (!recorded && signal.aborted) {
      const out = await finalizeAbortedCandidate(runs, taskId, runId, token, callerSignal);
      options.onChanged?.();
      return out;
    }
    options.onChanged?.();
    return recorded ? { outcome: 'no_submission', detail: noSubDetail } : { outcome: 'stopped' };
  }
}

async function restorePreviousSubmissionIfOwned(
  runs: RunStore,
  taskId: string,
  runId: string,
  token: string,
  previous: PersistedSubmissionMeta,
): Promise<boolean> {
  const updated = await runs.changeIfExists(taskId, (run) => {
    const cand = run.candidates.find((row) => row.runId === runId);
    if (cand?.phase !== 'running' || (cand.worker && cand.worker.token !== token)) {
      return { save: false, value: false };
    }
    cand.phase = 'review';
    cand.worker = undefined;
    cand.submission = previous;
    cand.previousSummary = previous.summary;
    cand.pendingRevision = undefined;
    cand.detail = undefined;
    cand.updatedAt = new Date().toISOString();
    return { save: true, value: true };
  });
  return Boolean(updated);
}

async function markCandidateStoppedIfOwned(runs: RunStore, taskId: string, runId: string, token: string): Promise<boolean> {
  const updated = await runs.changeIfExists(taskId, (run) => {
    const cand = run.candidates.find((row) => row.runId === runId);
    if (cand?.phase !== 'running' || (cand.worker && cand.worker.token !== token)) {
      return { save: false, value: false };
    }
    cand.phase = 'stopped';
    cand.worker = undefined;
    cand.submission = undefined;
    cand.pendingRevision = undefined;
    cand.detail = undefined;
    cand.queuedComments = [];
    cand.updatedAt = new Date().toISOString();
    return { save: true, value: true };
  });
  return Boolean(updated);
}

async function markCandidateFailedIfOwned(runs: RunStore, taskId: string, runId: string, token: string, error: string): Promise<boolean> {
  const updated = await runs.changeIfExists(taskId, (run) => {
    const cand = run.candidates.find((row) => row.runId === runId);
    if (cand?.phase !== 'running' || (cand.worker && cand.worker.token !== token)) {
      return { save: false, value: false };
    }
    cand.phase = 'failed';
    cand.worker = undefined;
    cand.submission = undefined;
    cand.pendingRevision = undefined;
    cand.detail = error;
    cand.queuedComments = [];
    cand.updatedAt = new Date().toISOString();
    return { save: true, value: true };
  });
  return Boolean(updated);
}

export function resolveCandidateSelector(candidates: readonly PersistedCandidateState[], selector?: string, requireReview = false): PersistedCandidateState {
  if (selector) {
    const clean = selector.trim();
    const byRunId = candidates.find((cand) => cand.runId === clean);
    if (byRunId) {
      if (requireReview && byRunId.phase !== 'review') throw new Error(`Candidate "${byRunId.label}" (${byRunId.runId}) has no submission waiting for review.`);
      return byRunId;
    }
    if (/^[1-9]\d*$/.test(clean)) {
      const byIndex = candidates[Number(clean) - 1];
      if (byIndex) {
        if (requireReview && byIndex.phase !== 'review') {
          throw new Error(`Candidate "${byIndex.label}" (${byIndex.runId}) has no submission waiting for review.`);
        }
        return byIndex;
      }
    }
    const exactCase = candidates.filter((cand) => cand.label === clean);
    if (exactCase.length === 1) {
      if (requireReview && exactCase[0]!.phase !== 'review') {
        throw new Error(`Candidate "${exactCase[0]!.label}" (${exactCase[0]!.runId}) has no submission waiting for review.`);
      }
      return exactCase[0]!;
    }
    if (exactCase.length > 1) {
      throw new Error(`Candidate label "${clean}" is ambiguous (${exactCase.map((c) => `${c.runId} "${c.label}"`).join(', ')}). Specify --run <run-id>.`);
    }
    const lower = clean.toLowerCase();
    const byLabel = candidates.filter((cand) => cand.label.toLowerCase() === lower);
    if (byLabel.length === 1) {
      if (requireReview && byLabel[0]!.phase !== 'review') {
        throw new Error(`Candidate "${byLabel[0]!.label}" (${byLabel[0]!.runId}) has no submission waiting for review.`);
      }
      return byLabel[0]!;
    }
    if (byLabel.length > 1) {
      throw new Error(`Candidate label "${clean}" is ambiguous (${byLabel.map((c) => `${c.runId} "${c.label}"`).join(', ')}). Specify --run <run-id>.`);
    }
    throw new Error(`Candidate "${clean}" was not found. Available candidates: ${candidates.map((c) => `${c.runId} (${c.label})`).join(', ')}.`);
  }

  if (requireReview) {
    const ready = candidates.filter((cand) => cand.phase === 'review');
    if (ready.length === 0) throw new Error('No submitted edits are waiting for a decision.');
    if (ready.length > 1) {
      throw new Error(`Multiple candidates are ready for review (${ready.map((c) => `${c.runId} "${c.label}"`).join(', ')}). Specify --run <run-id>.`);
    }
    return ready[0]!;
  }

  if (candidates.length === 1) return candidates[0]!;
  const commentable = candidates.filter((cand) => cand.phase === 'review' || cand.phase === 'running');
  if (commentable.length === 1) return commentable[0]!;
  if (commentable.length > 1) {
    throw new Error(`Multiple candidates are active (${commentable.map((c) => `${c.runId} "${c.label}"`).join(', ')}). Specify --run <run-id>.`);
  }
  const ready = candidates.filter((cand) => cand.phase === 'review');
  if (ready.length === 1) return ready[0]!;
  throw new Error(`Specify --run <run-id> (${candidates.map((c) => `${c.runId} "${c.label}"`).join(', ')}).`);
}

export type AcceptCandidateResult =
  | { applied: true; runId: string; label: string; files: string[]; summary: string; siblingWorkers: PersistedWorkerOwner[] }
  | { applied: false; runId: string; label: string; failures: EditFailure[]; token: string; flushedCommentIds: string[] };

/**
 * Statelessly accepts a waiting candidate submission under a folder-level `apply.lock`.
 * Lock hierarchy: `apply.lock` -> `runs/<taskId>.json.lock` -> `tasks.json.lock`.
 */
export async function acceptPersistedCandidate(options: {
  folder: string;
  taskId: string;
  runSelector?: string;
  spawning?: boolean;
  validateRevisionTarget?(cand: PersistedCandidateState): void | Promise<void>;
  tasks: TaskStore;
  runs: RunStore;
  log?: DiagnosticLog;
}): Promise<AcceptCandidateResult> {
  const { folder, taskId, runSelector, tasks, runs, log } = options;
  const applyLockPath = path.join(tasks.directory, 'apply.lock');

  const outcome = await withFileLock(applyLockPath, async () => {
    const inner = await runs.change(taskId, async (run) => {
      const task = await tasks.task(taskId);
      if (task.status === 'applied') throw new Error('This task is already applied.');
      const head = await checkedOut(folder);
      const blocked = branchMismatchMessage(task, head.branch);
      if (blocked) throw new Error(blocked);

      const cand = resolveCandidateSelector(run.candidates, runSelector, true);
      if (cand.queuedComments.length > 0) {
        throw new Error('Queued review comments are waiting on this submission; wait for the revision turn before accepting.');
      }
      const editsFile = editsFilePath(tasks.directory, taskId, run.multi, cand.runId);
      const list = await readEditList(editsFile);
      if (!list || list.records.length === 0) {
        throw new Error('No submitted edits are waiting for a decision.');
      }

      const applied = await applyEditList(folder, list, { log });
      if (!applied.ok) {
        await options.validateRevisionTarget?.(cand);
        const nowIso = new Date().toISOString();
        const token = randomUUID();
        const flushed = cand.queuedComments.splice(0);
        const comment = flushed.length > 0 ? formatReviewComments(flushed) : undefined;
        const previousSubmission = cand.submission;
        cand.previousSummary = cand.submission?.summary ?? cand.previousSummary;
        cand.submission = undefined;
        cand.phase = 'running';
        cand.pendingRevision = {
          failures: applied.failures,
          ...(comment ? { comment } : {}),
          ...(previousSubmission ? { previousSubmission } : {}),
        };
        cand.worker = {
          pid: process.pid,
          startedAt: nowIso,
          token,
          ...(options.spawning ? { spawning: true } : {}),
        };
        cand.detail = undefined;
        cand.updatedAt = nowIso;
        return {
          applied: false as const,
          runId: cand.runId,
          label: cand.label,
          failures: applied.failures,
          token,
          flushedCommentIds: flushed.map((item) => item.id),
        };
      }

      const siblingWorkers: PersistedWorkerOwner[] = [];
      const nowIso = new Date().toISOString();
      const summary = cand.submission?.summary ?? '';
      for (const slot of run.candidates) {
        if (slot.runId !== cand.runId && slot.worker) {
          siblingWorkers.push(slot.worker);
        }
        slot.phase = 'stopped';
        slot.worker = undefined;
        slot.submission = undefined;
        slot.pendingRevision = undefined;
        slot.queuedComments = [];
        slot.updatedAt = nowIso;
      }
      await tasks.markApplied(taskId);
      return {
        applied: true as const,
        runId: cand.runId,
        label: cand.label,
        files: applied.written,
        summary,
        siblingWorkers,
      };
    });

    if (inner.applied) {
      for (const worker of inner.siblingWorkers) signalForeignWorker(worker);
      await runs.remove(taskId);
    }
    return inner;
  });

  return outcome;
}

export async function rejectPersistedCandidate(options: {
  folder: string;
  taskId: string;
  runSelector?: string;
  tasks: TaskStore;
  runs: RunStore;
}): Promise<{ rejectedRunId: string; label: string; deleteTask: boolean; worker?: PersistedWorkerOwner }> {
  const { folder, taskId, runSelector, tasks, runs } = options;
  const task = await tasks.task(taskId);
  if (task.status === 'applied') throw new Error('This task is already applied.');
  const head = await checkedOut(folder);
  const blocked = branchMismatchMessage(task, head.branch);
  if (blocked) throw new Error(blocked);

  const result = await runs.change(taskId, async (run) => {
    const freshTask = await tasks.task(taskId);
    if (freshTask.status === 'applied') throw new Error('This task is already applied.');
    const freshHead = await checkedOut(folder);
    const freshBlocked = branchMismatchMessage(freshTask, freshHead.branch);
    if (freshBlocked) throw new Error(freshBlocked);

    const cand = resolveCandidateSelector(run.candidates, runSelector, true);
    const worker = cand.worker;
    const editsFile = editsFilePath(tasks.directory, taskId, run.multi, cand.runId);
    cand.phase = 'rejected';
    cand.worker = undefined;
    cand.submission = undefined;
    cand.pendingRevision = undefined;
    cand.detail = undefined;
    cand.queuedComments = [];
    cand.updatedAt = new Date().toISOString();
    await rm(editsFile, { force: true }).catch(() => undefined);

    const hasRemaining = run.candidates.some((other) => other.runId !== cand.runId && (other.phase === 'running' || other.phase === 'review'));
    const deleteTask = !hasRemaining;
    if (deleteTask) {
      await tasks.remove(taskId).catch((error) => {
        if (isTaskNotFound(error)) return;
        throw error;
      });
    }
    return {
      rejectedRunId: cand.runId,
      label: cand.label,
      deleteTask,
      worker,
    };
  });

  signalForeignWorker(result.worker);
  if (result.deleteTask) {
    await runs.remove(taskId);
  }
  return result;
}

export type CommentCandidateResult =
  | { status: 'started'; runId: string; label: string; token: string; commentIds: string[] }
  | { status: 'queued'; runId: string; label: string; commentId: string; queuedCount: number };

export async function commentOnPersistedCandidate(options: {
  folder: string;
  taskId: string;
  runSelector?: string;
  comment: ReviewCommentInput | string;
  spawning?: boolean;
  isLocallyActive?(runId: string, token?: string): boolean;
  validateRevisionTarget?(cand: PersistedCandidateState): void | Promise<void>;
  tasks: TaskStore;
  runs: RunStore;
}): Promise<CommentCandidateResult> {
  const { folder, taskId, runSelector, tasks, runs } = options;
  const task = await tasks.task(taskId);
  if (task.status === 'applied') throw new Error('This task is already applied.');
  const head = await checkedOut(folder);
  const blocked = branchMismatchMessage(task, head.branch);
  if (blocked) throw new Error(blocked);

  const rawText = typeof options.comment === 'string' ? options.comment.trim() : options.comment.body.trim();
  if (!rawText) throw new Error('Enter a review comment first.');

  // Reconcile any dead background worker first so comments are never queued onto a crashed PID.
  await runs.loadReconciled(taskId, options.isLocallyActive);

  return runs.change(taskId, async (run) => {
    const freshTask = await tasks.task(taskId);
    if (freshTask.status === 'applied') throw new Error('This task is already applied.');
    const freshHead = await checkedOut(folder);
    const freshBlocked = branchMismatchMessage(freshTask, freshHead.branch);
    if (freshBlocked) throw new Error(freshBlocked);

    const cand = resolveCandidateSelector(run.candidates, runSelector, false);

    if (cand.phase === 'review') {
      await options.validateRevisionTarget?.(cand);
      const nowIso = new Date().toISOString();
      const token = randomUUID();
      const prior = cand.queuedComments.splice(0);
      const commentIds = [...prior.map((item) => item.id)];
      let formatted: string;
      if (typeof options.comment === 'string') {
        const parts = [...(prior.length > 0 ? [formatReviewComments(prior)] : []), rawText];
        formatted = parts.join('\n\n');
      } else {
        commentIds.push(options.comment.id);
        formatted = formatReviewComments([...prior, options.comment]);
      }
      const previousSubmission = cand.submission;
      cand.previousSummary = cand.submission?.summary ?? cand.previousSummary;
      cand.submission = undefined;
      cand.phase = 'running';
      cand.pendingRevision = {
        comment: formatted,
        ...(previousSubmission ? { previousSubmission } : {}),
      };
      cand.worker = {
        pid: process.pid,
        startedAt: nowIso,
        token,
        ...(options.spawning ? { spawning: true } : {}),
      };
      cand.detail = undefined;
      cand.updatedAt = nowIso;
      return {
        status: 'started' as const,
        runId: cand.runId,
        label: cand.label,
        token,
        commentIds,
      };
    }

    if (cand.phase === 'running') {
      const queuedItem: ReviewCommentInput =
        typeof options.comment === 'string'
          ? {
              id: randomUUID(),
              path: 'submission',
              startLine: 1,
              endLine: 1,
              side: 'proposed',
              body: rawText,
            }
          : options.comment;
      cand.queuedComments.push(queuedItem);
      cand.updatedAt = new Date().toISOString();
      return {
        status: 'queued' as const,
        runId: cand.runId,
        label: cand.label,
        commentId: queuedItem.id,
        queuedCount: cand.queuedComments.length,
      };
    }

    throw new Error(`Candidate "${cand.label}" (${cand.runId}) is ${cand.phase} and cannot take comments.`);
  });
}

export async function removePersistedQueuedComment(runs: RunStore, taskId: string, commentId: string, runSelector = 'run-1'): Promise<boolean> {
  const removed = await runs.changeIfExists(taskId, (run) => {
    let cand = run.candidates.find((row) => row.runId === runSelector);
    if (!cand) {
      try {
        cand = resolveCandidateSelector(run.candidates, runSelector, false);
      } catch {
        return { save: false, value: false };
      }
    }
    const idx = cand.queuedComments.findIndex((item) => item.id === commentId);
    if (idx < 0) return { save: false, value: false };
    cand.queuedComments.splice(idx, 1);
    cand.updatedAt = new Date().toISOString();
    return { save: true, value: true };
  });
  return Boolean(removed);
}

export async function flushPersistedQueuedComments(options: {
  folder: string;
  tasks: TaskStore;
  runs: RunStore;
  taskId: string;
  spawning?: boolean;
  canStart?(cand: PersistedCandidateState): boolean | Promise<boolean>;
}): Promise<Array<{ runId: string; token: string; commentIds: string[] }>> {
  const { folder, tasks, runs, taskId, spawning = false, canStart } = options;
  const started = await runs.changeIfExists(taskId, async (run) => {
    const task = await tasks.task(taskId).catch((error) => {
      if (isTaskNotFound(error)) return undefined;
      throw error;
    });
    if (task?.status !== 'open') return { save: false, value: [] };
    const head = await checkedOut(folder);
    if (branchMismatchMessage(task, head.branch)) return { save: false, value: [] };

    const flushed: Array<{ runId: string; token: string; commentIds: string[] }> = [];
    const nowIso = new Date().toISOString();
    for (const cand of run.candidates) {
      if (cand.phase !== 'review' || cand.queuedComments.length === 0) continue;
      if (canStart && !(await canStart(cand))) continue;
      const batch = cand.queuedComments.splice(0);
      const token = randomUUID();
      const previousSubmission = cand.submission;
      cand.previousSummary = cand.submission?.summary ?? cand.previousSummary;
      cand.submission = undefined;
      cand.phase = 'running';
      cand.pendingRevision = {
        comment: formatReviewComments(batch),
        ...(previousSubmission ? { previousSubmission } : {}),
      };
      cand.worker = {
        pid: process.pid,
        startedAt: nowIso,
        token,
        ...(spawning ? { spawning: true } : {}),
      };
      cand.detail = undefined;
      cand.updatedAt = nowIso;
      flushed.push({ runId: cand.runId, token, commentIds: batch.map((item) => item.id) });
    }
    return { save: flushed.length > 0, value: flushed };
  });
  return started ?? [];
}

export async function startStaleRevisionIfReview(options: {
  folder: string;
  tasks: TaskStore;
  runs: RunStore;
  taskId: string;
  runId: string;
  expectedSubmissionId?: string;
  failures: EditFailure[];
  spawning?: boolean;
  canStart?(cand: PersistedCandidateState): boolean | Promise<boolean>;
}): Promise<{ started: true; token: string; flushedCommentIds: string[] } | { started: false }> {
  const { folder, tasks, runs, taskId, runId, expectedSubmissionId, failures, spawning, canStart } = options;
  type StaleStartResult = { started: true; token: string; flushedCommentIds: string[] } | { started: false };
  const result = await runs.changeIfExists<StaleStartResult>(taskId, async (run) => {
    const task = await tasks.task(taskId).catch((error) => {
      if (isTaskNotFound(error)) return undefined;
      throw error;
    });
    if (task?.status !== 'open') return { save: false, value: { started: false as const } };
    const head = await checkedOut(folder);
    if (branchMismatchMessage(task, head.branch)) return { save: false, value: { started: false as const } };

    const cand = run.candidates.find((row) => row.runId === runId);
    if (cand?.phase !== 'review') return { save: false, value: { started: false as const } };
    if (expectedSubmissionId && cand.submission?.id !== expectedSubmissionId) {
      return { save: false, value: { started: false as const } };
    }
    if (canStart && !(await canStart(cand))) {
      return { save: false, value: { started: false as const } };
    }
    const nowIso = new Date().toISOString();
    const token = randomUUID();
    const batch = cand.queuedComments.splice(0);
    const comment = batch.length > 0 ? formatReviewComments(batch) : undefined;
    const previousSubmission = cand.submission;
    cand.previousSummary = cand.submission?.summary ?? cand.previousSummary;
    cand.submission = undefined;
    cand.phase = 'running';
    cand.pendingRevision = {
      failures,
      ...(comment ? { comment } : {}),
      ...(previousSubmission ? { previousSubmission } : {}),
    };
    cand.worker = {
      pid: process.pid,
      startedAt: nowIso,
      token,
      ...(spawning ? { spawning: true } : {}),
    };
    cand.detail = undefined;
    cand.updatedAt = nowIso;
    return {
      save: true,
      value: {
        started: true as const,
        token,
        flushedCommentIds: batch.map((item) => item.id),
      },
    };
  });
  return result ?? { started: false };
}

export async function stopPersistedTask(
  runs: RunStore,
  taskId: string,
  runSelector?: string,
): Promise<{ stoppedRuns: string[]; workers: PersistedWorkerOwner[] }> {
  const result = await runs.changeIfExists(taskId, (run) => {
    const targets = runSelector ? [resolveCandidateSelector(run.candidates, runSelector, false)] : run.candidates;
    const stoppedRuns: string[] = [];
    const candidateWorkers: PersistedWorkerOwner[] = [];
    const nowIso = new Date().toISOString();
    for (const cand of targets) {
      if (cand.phase !== 'running') continue;
      if (cand.worker) candidateWorkers.push(cand.worker);
      cand.phase = 'stopped';
      cand.submission = undefined;
      cand.worker = undefined;
      cand.pendingRevision = undefined;
      cand.detail = undefined;
      cand.queuedComments = [];
      cand.updatedAt = nowIso;
      stoppedRuns.push(cand.runId);
    }
    // Only send a POSIX OS signal to a detached worker PID if no remaining running candidate shares it.
    const stillRunningPids = new Set(run.candidates.filter((c) => c.phase === 'running' && c.worker).map((c) => c.worker!.pid));
    const workers = candidateWorkers.filter((w) => !stillRunningPids.has(w.pid));
    return {
      save: stoppedRuns.length > 0,
      value: { stoppedRuns, workers },
    };
  });
  const outcome = result ?? { stoppedRuns: [], workers: [] };
  for (const worker of outcome.workers) signalForeignWorker(worker);
  return outcome;
}
