import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type Anthropic from '@anthropic-ai/sdk';
import { DiagnosticLog, diagnosticError, emptyEditList } from '@warden/shared';
import type { AcpBinding, EditFailure, Task } from '@warden/shared';
import { resolveAcpBinding, validateAcpBinding } from './acp/binding.js';
import type { AcpProfile } from './acp/contracts.js';
import { acpErrorMessage } from './acp/diagnostics.js';
import { composeSlotPrompt } from './acp/profiles.js';
import { AcpSession } from './acp/session.js';
import { checkedOut } from './branch.js';
import { ApiSession } from './edits/api-session.js';
import { EDIT_INSTRUCTIONS, PLAN_INSTRUCTIONS, buildRevisionPrompt } from './edits/instructions.js';
import { EditToolServer } from './edits/mcp.js';
import { readEditList } from './edits/preview.js';
import { formatReviewComments, type ReviewCommentInput } from './edits/review-comments-format.js';
import { EditSession, applyEditList, fileEditStore, type EditSubmission } from './edits/session.js';
import { processExited } from './liveness.js';
import type { PlanStore } from './plan-store.js';
import {
  editsFilePath,
  registerActiveWorkerToken,
  removeTaskArtifacts,
  unregisterActiveWorkerToken,
  type PersistedCandidateState,
  type PersistedWorkerOwner,
  type RunStore,
} from './runs.js';
import type { TaskStore } from './tasks.js';

export function signalForeignWorker(worker: PersistedWorkerOwner | undefined): void {
  if (!worker || worker.pid === process.pid || worker.pid <= 0) return;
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

export interface ExecuteCandidateTurnOptions {
  folder: string;
  taskId: string;
  runId: string;
  token: string;
  tasks: TaskStore;
  runs: RunStore;
  plans: PlanStore;
  resolveProfile(profileId?: string): AcpProfile;
  allowedTools(): readonly string[];
  client(): Anthropic;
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
  const { folder, taskId, runId, token, tasks, runs, plans, signal } = options;
  const log = options.log ?? new DiagnosticLog();
  registerActiveWorkerToken(token);
  try {
    return await runCandidateTurnLoop({ ...options, folder, taskId, runId, token, tasks, runs, plans, signal, log });
  } finally {
    unregisterActiveWorkerToken(token);
  }
}

async function runCandidateTurnLoop(options: ExecuteCandidateTurnOptions & { log: DiagnosticLog }): Promise<CandidateTurnOutcome> {
  const { folder, taskId, runId, token, tasks, runs, plans, signal, log } = options;

  for (;;) {
    if (signal?.aborted) {
      await markCandidateStoppedIfOwned(runs, taskId, runId, token);
      options.onChanged?.();
      return { outcome: 'stopped' };
    }

    const claimed = await runs.changeIfExists(taskId, (run) => {
      const cand = run.candidates.find((row) => row.runId === runId);
      if (cand?.phase !== 'running' || (cand.worker && cand.worker.token !== token)) {
        return { save: false, value: undefined };
      }
      const nowIso = new Date().toISOString();
      cand.worker = {
        pid: process.pid,
        startedAt: cand.worker?.startedAt ?? nowIso,
        token,
      };
      cand.updatedAt = nowIso;
      const pendingRevision = cand.pendingRevision;
      cand.pendingRevision = undefined;
      return {
        save: true,
        value: {
          prompt: run.prompt,
          kind: run.kind,
          multi: run.multi,
          cand: { ...cand },
          pendingRevision,
        },
      };
    });

    if (!claimed) return { outcome: 'stopped' };

    let task: Task;
    try {
      task = await tasks.task(taskId);
    } catch {
      return { outcome: 'stopped' };
    }
    if (task.status === 'applied') return { outcome: 'stopped' };

    const headNow = await checkedOut(folder);
    const blocked = branchMismatchMessage(task, headNow.branch);
    if (blocked) {
      await markCandidateFailedIfOwned(runs, taskId, runId, token, blocked);
      options.onChanged?.();
      return { outcome: 'failed', error: blocked };
    }

    const binding = await resolveAcpBinding(tasks, taskId);
    const planFile = plans.filePath(task.branch);
    const editsFile = editsFilePath(tasks.directory, taskId, claimed.multi, runId);
    const instructions = claimed.kind === 'plan' ? PLAN_INSTRUCTIONS : EDIT_INSTRUCTIONS;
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

    let session: AcpSession | ApiSession | undefined;
    let tools: EditToolServer | undefined;
    let capturedSubmission: EditSubmission | undefined;
    let titleQueue: Promise<void> = Promise.resolve();

    const applyAgentTitle = (newTitle: string, fromSessionInfo = false) => {
      titleQueue = titleQueue
        .then(async () => {
          if (signal?.aborted) return;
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
      planFile,
      store: fileEditStore(editsFile),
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
      submitted: (submission) => {
        capturedSubmission = submission;
      },
    });

    const validate = async () => {
      if (signal?.aborted) throw new Error('Stopped.');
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

    const onAbort = () => {
      void session?.disconnect().catch(() => undefined);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    let turnError: string | undefined;
    let lastReply = '';

    try {
      if (signal?.aborted) throw new Error('Stopped.');
      if (claimed.cand.target.kind === 'anthropic') {
        const apiSession = new ApiSession({
          binding,
          model: claimed.cand.target.model,
          edits,
          instructions,
          client: options.client,
          validate,
          changed: () => options.onChanged?.(),
          fileActivity: (relativePath) => {
            options.onFileActivity?.({ action: 'inspecting', path: relativePath, editCount });
          },
          log,
        });
        session = apiSession;
        options.onSessionChange?.(apiSession);
        if (!signal?.aborted) await apiSession.connect();
        if (!signal?.aborted) await apiSession.send(turnPrompt);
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
            if (signal?.aborted || message === 'Stopped.') return;
            options.onConnectionFailed?.(failedProfile, message);
          },
          log,
          report: (diagnostic) => log.write('error', 'acp.session.diagnostic', { diagnostic }),
        });
        session = acpSession;
        options.onSessionChange?.(acpSession);
        if (!signal?.aborted) await acpSession.connect(profile);
        if (!signal?.aborted) await acpSession.send(turnPrompt);
        lastReply = acpSession.lastReply().trim();
      }
      await titleQueue;
    } catch (error) {
      if (!signal?.aborted) {
        turnError = session?.lastError() ?? acpErrorMessage(error);
        log.write('error', 'task.turn.failed', { task: taskId, run: runId, ...diagnosticError(error) });
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
      options.onSessionChange?.(undefined);
      await session?.close().catch(() => undefined);
      await tools?.close().catch(() => undefined);
    }

    if (signal?.aborted) {
      await markCandidateStoppedIfOwned(runs, taskId, runId, token);
      options.onChanged?.();
      return { outcome: 'stopped' };
    }

    if (capturedSubmission && !turnError) {
      const submission = capturedSubmission;
      const currentHead = await checkedOut(folder);
      const latestTask = await tasks.task(taskId).catch(() => undefined);
      if (!latestTask || latestTask.status === 'applied') return { outcome: 'stopped' };
      const onTaskBranch = latestTask.branch === null || latestTask.branch === currentHead.branch;

      type PostSubmitStep = { kind: 'aborted' } | { kind: 'continue'; flushedIds: string[] } | { kind: 'review' };
      const nextStep = await runs.changeIfExists<PostSubmitStep>(taskId, (run) => {
        const cand = run.candidates.find((row) => row.runId === runId);
        if (cand?.phase !== 'running' || (cand.worker && cand.worker.token !== token)) {
          return { save: false, value: { kind: 'aborted' as const } };
        }
        const nowIso = new Date().toISOString();
        if (onTaskBranch && cand.queuedComments.length > 0) {
          const batch = cand.queuedComments.splice(0);
          cand.previousSummary = submission.summary;
          cand.pendingRevision = { comment: formatReviewComments(batch) };
          cand.updatedAt = nowIso;
          return {
            save: true,
            value: { kind: 'continue' as const, flushedIds: batch.map((item) => item.id) },
          };
        }
        cand.phase = 'review';
        cand.worker = undefined;
        cand.submission = {
          id: submission.id,
          summary: submission.summary,
          submittedAt: submission.submittedAt,
        };
        cand.previousSummary = submission.summary;
        cand.pendingRevision = undefined;
        cand.detail = undefined;
        cand.updatedAt = nowIso;
        return { save: true, value: { kind: 'review' as const } };
      });

      if (!nextStep || nextStep.kind === 'aborted') {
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
      const cand = run.candidates.find((row) => row.runId === runId);
      if (cand?.phase !== 'running' || (cand.worker && cand.worker.token !== token)) {
        return { save: false, value: false };
      }
      cand.phase = 'no_submission';
      cand.worker = undefined;
      cand.pendingRevision = undefined;
      cand.detail = noSubDetail;
      cand.queuedComments = [];
      cand.updatedAt = new Date().toISOString();
      return { save: true, value: true };
    });
    options.onChanged?.();
    return recorded ? { outcome: 'no_submission', detail: noSubDetail } : { outcome: 'stopped' };
  }
}

async function markCandidateStoppedIfOwned(runs: RunStore, taskId: string, runId: string, token: string): Promise<boolean> {
  const updated = await runs.changeIfExists(taskId, (run) => {
    const cand = run.candidates.find((row) => row.runId === runId);
    if (cand?.phase !== 'running' || (cand.worker && cand.worker.token !== token)) {
      return { save: false, value: false };
    }
    cand.phase = 'stopped';
    cand.worker = undefined;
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
    const lower = clean.toLowerCase();
    const byLabel = candidates.filter((cand) => cand.label.toLowerCase() === lower);
    if (byLabel.length === 1) {
      if (requireReview && byLabel[0]!.phase !== 'review') {
        throw new Error(`Candidate "${byLabel[0]!.label}" (${byLabel[0]!.runId}) has no submission waiting for review.`);
      }
      return byLabel[0]!;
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
  const ready = candidates.filter((cand) => cand.phase === 'review');
  if (ready.length === 1) return ready[0]!;
  throw new Error(`Specify --run <run-id> (${candidates.map((c) => `${c.runId} "${c.label}"`).join(', ')}).`);
}

export type AcceptCandidateResult =
  | { applied: true; runId: string; label: string; files: string[]; summary: string; siblingWorkers: PersistedWorkerOwner[] }
  | { applied: false; runId: string; label: string; failures: EditFailure[]; token: string; flushedCommentIds: string[] };

/**
 * Statelessly accepts a waiting candidate submission. If all edits match current files on disk,
 * writes them atomically with zero model calls, marks the task `applied`, stops sibling workers
 * and cleans up run/edit files. If any edit no longer matches, writes nothing and transitions the
 * candidate to a revision turn (`phase: 'running'`) with a fresh worker token.
 */
export async function acceptPersistedCandidate(options: {
  folder: string;
  taskId: string;
  runSelector?: string;
  spawning?: boolean;
  tasks: TaskStore;
  runs: RunStore;
  plans: PlanStore;
  log?: DiagnosticLog;
}): Promise<AcceptCandidateResult> {
  const { folder, taskId, runSelector, tasks, runs, plans, log } = options;
  const task = await tasks.task(taskId);
  if (task.status === 'applied') throw new Error('This task is already applied.');
  const head = await checkedOut(folder);
  const blocked = branchMismatchMessage(task, head.branch);
  if (blocked) throw new Error(blocked);
  const planFile = plans.filePath(task.branch);

  const outcome = await runs.change(taskId, async (run) => {
    const cand = resolveCandidateSelector(run.candidates, runSelector, true);
    const editsFile = editsFilePath(tasks.directory, taskId, run.multi, cand.runId);
    const list = await readEditList(editsFile);
    if (!list || list.records.length === 0) {
      throw new Error('No submitted edits are waiting for a decision.');
    }

    const applied = await applyEditList(folder, list, { planFile, log });
    if (!applied.ok) {
      const nowIso = new Date().toISOString();
      const token = randomUUID();
      const flushed = cand.queuedComments.splice(0);
      const comment = flushed.length > 0 ? formatReviewComments(flushed) : undefined;
      cand.previousSummary = cand.submission?.summary ?? cand.previousSummary;
      cand.submission = undefined;
      cand.phase = 'running';
      cand.pendingRevision = {
        failures: applied.failures,
        ...(comment ? { comment } : {}),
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
    for (const other of run.candidates) {
      if (other.runId === cand.runId) continue;
      if (other.worker) siblingWorkers.push(other.worker);
      if (other.phase === 'running') {
        other.phase = 'stopped';
        other.worker = undefined;
        other.pendingRevision = undefined;
        other.queuedComments = [];
        other.updatedAt = nowIso;
      }
    }
    const summary = cand.submission?.summary ?? '';
    return {
      applied: true as const,
      runId: cand.runId,
      label: cand.label,
      files: applied.written,
      summary,
      siblingWorkers,
    };
  });

  if (outcome.applied) {
    for (const worker of outcome.siblingWorkers) signalForeignWorker(worker);
    await tasks.markApplied(taskId);
    await removeTaskArtifacts(tasks.directory, taskId);
  }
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
    return {
      rejectedRunId: cand.runId,
      label: cand.label,
      deleteTask: !hasRemaining,
      worker,
    };
  });

  signalForeignWorker(result.worker);
  if (result.deleteTask) {
    await tasks.remove(taskId).catch(() => undefined);
    await removeTaskArtifacts(tasks.directory, taskId);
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

  return runs.change(taskId, (run) => {
    const cand =
      runSelector !== undefined
        ? resolveCandidateSelector(run.candidates, runSelector, false)
        : run.candidates.length === 1
          ? run.candidates[0]!
          : resolveCandidateSelector(run.candidates, undefined, false);

    if (cand.phase === 'review') {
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
      cand.previousSummary = cand.submission?.summary ?? cand.previousSummary;
      cand.submission = undefined;
      cand.phase = 'running';
      cand.pendingRevision = { comment: formatted };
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

export async function removePersistedQueuedComment(runs: RunStore, taskId: string, commentId: string, runId = 'run-1'): Promise<boolean> {
  const removed = await runs.changeIfExists(taskId, (run) => {
    const cand = run.candidates.find((row) => row.runId === runId);
    if (!cand) return { save: false, value: false };
    const idx = cand.queuedComments.findIndex((item) => item.id === commentId);
    if (idx < 0) return { save: false, value: false };
    cand.queuedComments.splice(idx, 1);
    cand.updatedAt = new Date().toISOString();
    return { save: true, value: true };
  });
  return Boolean(removed);
}

export async function flushPersistedQueuedComments(
  runs: RunStore,
  taskId: string,
  spawning = false,
): Promise<Array<{ runId: string; token: string; commentIds: string[] }>> {
  const started = await runs.changeIfExists(taskId, (run) => {
    const flushed: Array<{ runId: string; token: string; commentIds: string[] }> = [];
    const nowIso = new Date().toISOString();
    for (const cand of run.candidates) {
      if (cand.phase !== 'review' || cand.queuedComments.length === 0) continue;
      const batch = cand.queuedComments.splice(0);
      const token = randomUUID();
      cand.previousSummary = cand.submission?.summary ?? cand.previousSummary;
      cand.submission = undefined;
      cand.phase = 'running';
      cand.pendingRevision = { comment: formatReviewComments(batch) };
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
  runs: RunStore;
  taskId: string;
  runId: string;
  expectedSubmissionId?: string;
  failures: EditFailure[];
  spawning?: boolean;
}): Promise<{ started: true; token: string; flushedCommentIds: string[] } | { started: false }> {
  const { runs, taskId, runId, expectedSubmissionId, failures, spawning } = options;
  type StaleStartResult = { started: true; token: string; flushedCommentIds: string[] } | { started: false };
  const result = await runs.changeIfExists<StaleStartResult>(taskId, (run) => {
    const cand = run.candidates.find((row) => row.runId === runId);
    if (cand?.phase !== 'review') return { save: false, value: { started: false as const } };
    if (expectedSubmissionId && cand.submission?.id !== expectedSubmissionId) {
      return { save: false, value: { started: false as const } };
    }
    const nowIso = new Date().toISOString();
    const token = randomUUID();
    const batch = cand.queuedComments.splice(0);
    const comment = batch.length > 0 ? formatReviewComments(batch) : undefined;
    cand.previousSummary = cand.submission?.summary ?? cand.previousSummary;
    cand.submission = undefined;
    cand.phase = 'running';
    cand.pendingRevision = {
      failures,
      ...(comment ? { comment } : {}),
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
    const workers: PersistedWorkerOwner[] = [];
    const nowIso = new Date().toISOString();
    for (const cand of targets) {
      if (cand.phase !== 'running') continue;
      if (cand.worker) workers.push(cand.worker);
      cand.phase = 'stopped';
      cand.worker = undefined;
      cand.pendingRevision = undefined;
      cand.detail = undefined;
      cand.queuedComments = [];
      cand.updatedAt = nowIso;
      stoppedRuns.push(cand.runId);
    }
    return {
      save: stoppedRuns.length > 0,
      value: { stoppedRuns, workers },
    };
  });
  const outcome = result ?? { stoppedRuns: [], workers: [] };
  for (const worker of outcome.workers) signalForeignWorker(worker);
  return outcome;
}
