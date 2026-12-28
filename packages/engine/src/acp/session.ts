import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import {
  client,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ClientConnection,
  type ContentBlock,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
  type ToolCallUpdate,
} from '@agentclientprotocol/sdk';
// System prompts are an opt-in draft capability; keep the rest of the client on stable types.
import type { SessionCapabilities as DraftSessionCapabilities, SystemPrompt } from '@agentclientprotocol/sdk/unstable';
import type { AcpStatus } from '@warden/shared';
import { DiagnosticLog, diagnosticError, diagnosticOutcome } from '@warden/shared';
import type { DiagnosticOutcome } from '@warden/shared';
import type { AcpProfile, AcpSessionOptions, AgentProcessInfo } from './contracts.js';
import { MAX_ACP_MESSAGE_BYTES } from './contracts.js';
import {
  applyProfileSessionConfig,
  applySessionControlUpdate,
  emptySessionControlState,
  initSessionControlState,
  requestSetConfigOption,
  requestSetMode,
  type SessionControlState,
} from './session-controls.js';
import { AcpStderr, acpDiagnosticSecrets, acpErrorMessage, acpFailureLog } from './diagnostics.js';
import { decidePermission, mergeToolCallUpdate } from './read-permissions.js';

declare const __WARDEN_VERSION__: string;
const CLIENT_VERSION = typeof __WARDEN_VERSION__ === 'undefined' ? 'development' : __WARDEN_VERSION__;
const MAX_TEXT = 256_000;
const STOP_REASONS = new Set(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled']);
const TRUNCATION = '\n[Content truncated]';
const STOP_GRACE_MS = 2_000;

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: string, limit = MAX_TEXT) =>
  value.length > limit ? value.slice(0, Math.max(0, limit - TRUNCATION.length)) + TRUNCATION.slice(0, limit) : value;
const message = acpErrorMessage;
const authRequired = (error: unknown) => !!error && typeof error === 'object' && 'code' in error && error.code === -32000;

type Runtime = {
  log: DiagnosticLog;
  profile: AcpProfile;
  generation: number;
  child: ChildProcessWithoutNullStreams;
  startedAt: string;
  started: Promise<void>;
  connection: ClientConnection;
  exit: Promise<void>;
  exited: boolean;
  stopping: boolean;
  initialized: boolean;
  sessionId?: string;
  systemPrompt?: SystemPrompt;
  controls: SessionControlState;
  pendingUpdates?: SessionNotification[];
  pendingBytes?: number;
  stderr: AcpStderr;
};

type Turn = {
  id: string;
  updates: number;
  runtime: Runtime;
  promise: Promise<void>;
  cancelling: boolean;
  ended?: boolean;
  sent: boolean;
  input: string;
  toolCalls: Map<string, ToolCallUpdate>;
};

/** A task-bound one-run ACP client. Warden supervises nothing the agent does with its own tools. */
export class AcpSession {
  private readonly log: DiagnosticLog;
  private readonly environment: string;
  private loggedStatus: AcpStatus = 'disconnected';
  private status: AcpStatus = 'disconnected';
  private error?: string;
  private reply = '';
  private runtime?: Runtime;
  private generation = 0;
  private connecting = false;
  private disposed = false;
  private turn?: Turn;
  private disconnecting?: Promise<void>;

  constructor(private readonly options: AcpSessionOptions) {
    this.log = (options.log ?? new DiagnosticLog()).child({ component: 'acp.task', task: options.binding.taskId, conversation: randomUUID() });
    this.environment = options.tools.instructions;
  }

  hasOpenTurn(): boolean {
    return !!this.turn;
  }

  currentStatus(): AcpStatus {
    return this.status;
  }

  lastError(): string | undefined {
    return this.error;
  }

  lastReply(): string {
    return this.reply;
  }

  isBusy(): boolean {
    return !!(this.turn || this.connecting || this.disconnecting || (this.status === 'error' && this.runtime && !this.runtime.exited));
  }

  retitle(title: string) {
    this.options.binding = { ...this.options.binding, title };
    this.options.changed();
  }

  /** The agent process this task run still owns. A stopping process is already being ended. */
  process(): AgentProcessInfo | undefined {
    const runtime = this.runtime;
    if (!runtime || runtime.exited || runtime.stopping || !runtime.child.pid) return undefined;
    return { pid: runtime.child.pid, profile: runtime.profile, startedAt: runtime.startedAt };
  }

  private timeout<T>(operation: Promise<T>, description: string, ms = this.options.timeoutMs ?? 15_000): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(description), { name: 'TimeoutError' })), ms);
    });
    return Promise.race([operation, deadline]).finally(() => clearTimeout(timer));
  }

  private current(runtime: Runtime) {
    return this.runtime === runtime && this.generation === runtime.generation && !runtime.stopping;
  }

  private notify() {
    if (this.status !== this.loggedStatus) {
      (this.runtime?.log ?? this.log).write('debug', 'acp.session.state', { previous: this.loggedStatus, status: this.status });
      this.loggedStatus = this.status;
    }
    this.options.changed();
  }

  private reportFailure(stage: string, error: unknown, runtime = this.runtime, log = runtime?.log ?? this.log) {
    try {
      const diagnostic = acpFailureLog(stage, error, {
        taskId: this.options.binding.taskId,
        profileId: runtime?.profile.id,
        stderr: runtime?.stderr.text,
        secrets: [...acpDiagnosticSecrets(runtime?.profile), ...(this.turn ? [this.turn.input] : [])],
      });
      log.write(authRequired(error) ? 'warn' : 'error', 'acp.failure', { stage, ...diagnosticError(error), diagnostic });
      this.options.report?.(diagnostic);
    } catch {
      // Diagnostics must never replace the original failure.
    }
  }

  private async request<T>(runtime: Runtime, method: string, operation: () => Promise<T>, description?: string): Promise<T> {
    const span = runtime.log.start('acp.request', { method, turn: this.turn?.runtime === runtime ? this.turn.id : undefined });
    try {
      const result = await (description ? this.timeout(operation(), description) : operation());
      span.end(runtime.generation === this.generation ? 'ok' : 'cancelled');
      return result;
    } catch (error) {
      span.end(runtime.generation === this.generation ? diagnosticOutcome(error) : 'cancelled', diagnosticError(error));
      throw error;
    }
  }

  private validateProfile(profile: AcpProfile) {
    if (
      !profile.id ||
      profile.id.length > 500 ||
      typeof profile.label !== 'string' ||
      profile.label.length > 1_000 ||
      !profile.command?.trim() ||
      profile.command.includes('\0') ||
      !Array.isArray(profile.args) ||
      profile.args.some((arg) => typeof arg !== 'string' || arg.includes('\0')) ||
      Object.entries(profile.env ?? {}).some(([key, value]) => !key || /[=\0]/.test(key) || typeof value !== 'string' || value.includes('\0'))
    )
      throw new Error('Invalid agent profile. Check its executable, arguments and environment variables.');
  }

  async connect(profile: AcpProfile): Promise<void> {
    if (this.disposed) throw new Error('This task session is closed.');
    if (this.connecting || this.runtime || this.disconnecting) throw new Error('The agent is already connected or connecting.');
    this.validateProfile(profile);
    this.connecting = true;
    const log = this.log.child({ connection: randomUUID(), profile: profile.id }, acpDiagnosticSecrets(profile));
    const span = log.start('acp.connect', {}, 'info');
    let outcome: DiagnosticOutcome = 'error';
    const generation = ++this.generation;
    let runtime: Runtime | undefined;
    let stage = 'validate';
    try {
      await this.options.validate();
      if (generation !== this.generation || this.disposed) throw new Error('Connection cancelled.');
      this.status = 'connecting';
      this.error = undefined;
      this.notify();
      stage = 'spawn';
      runtime = this.spawn(profile, generation, log);
      this.runtime = runtime;
      // Missing executables must fail before the protocol writes to their closed pipes.
      await log.measure('acp.spawn', () => this.timeout(runtime!.started, 'Starting the agent timed out.'));
      if (!this.current(runtime) || runtime.exited) throw new Error('Connection closed.');
      stage = 'initialize';
      const initialized = await this.request(
        runtime,
        'initialize',
        () =>
          runtime!.connection.agent.request('initialize', {
            protocolVersion: PROTOCOL_VERSION,
            clientInfo: { name: 'warden', title: 'Warden', version: CLIENT_VERSION },
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
              _meta: { terminal_output_delta: true },
              session: { configOptions: { boolean: {} }, notices: {}, compaction: {} },
            },
          }),
        'Agent initialization timed out. Check that the command supports ACP, then reconnect.',
      );
      if (!this.current(runtime)) throw new Error('Connection closed.');
      if (!object(initialized) || initialized.protocolVersion !== PROTOCOL_VERSION)
        throw new Error('The agent returned an invalid or incompatible ACP protocol version.');
      runtime.initialized = true;
      // The draft field is opt-in; an absent, null or malformed capability is not support.
      if (object((initialized.agentCapabilities?.sessionCapabilities as DraftSessionCapabilities | undefined)?.systemPrompt))
        runtime.systemPrompt = { mode: 'append', content: [{ type: 'text', text: this.environment }] };
      log.write('debug', 'acp.negotiated', {
        protocolVersion: initialized.protocolVersion,
        agentVersion: initialized.agentInfo?.version,
        instructions: runtime.systemPrompt ? 'system' : 'user',
      });
      stage = 'session/new';
      await this.openSession(runtime);
      outcome = 'ok';
    } catch (error) {
      outcome = generation !== this.generation ? 'cancelled' : diagnosticOutcome(error);
      if (generation === this.generation) {
        this.reportFailure(stage, error, runtime, log);
        this.status = 'error';
        this.error = authRequired(error)
          ? 'The agent requires authentication. Authenticate with Warden: Configure ACP or sign in externally.'
          : `Unable to connect to the agent: ${message(error)}`;
        this.options.connectionFailed?.(profile, this.error);
        this.notify();
      }
      if (runtime) await this.stopRuntime(runtime).catch(() => undefined);
      throw error;
    } finally {
      this.connecting = false;
      span.end(outcome, { stage });
    }
  }

  private spawn(profile: AcpProfile, generation: number, log: DiagnosticLog): Runtime {
    const child = spawn(profile.command, profile.args, {
      cwd: this.options.binding.folder,
      env: { ...process.env, ...profile.env },
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let exited!: () => void;
    const exit = new Promise<void>((resolve) => {
      exited = resolve;
    });
    const runtime = {
      log,
      profile,
      generation,
      child,
      startedAt: new Date().toISOString(),
      started: once(child, 'spawn').then(() => undefined),
      exit,
      exited: false,
      stopping: false,
      initialized: false,
      controls: emptySessionControlState(),
      stderr: new AcpStderr(),
    } as Runtime;
    const app = client({ name: 'Warden' })
      .onNotification('session/update', ({ params }) => this.update(runtime, params))
      .onRequest('session/request_permission', ({ params, signal }) => this.permission(runtime, params, signal));
    runtime.connection = app.connect(
      ndJsonStream(
        Writable.toWeb(child.stdin) as unknown as Parameters<typeof ndJsonStream>[0],
        Readable.toWeb(child.stdout) as unknown as Parameters<typeof ndJsonStream>[1],
        { maxMessageBytes: MAX_ACP_MESSAGE_BYTES },
      ),
    );
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      runtime.stderr.append(chunk);
    });
    child.once('spawn', () => log.write('debug', 'acp.process.started', { pid: child.pid }));
    const ended = (reason: string) => {
      if (runtime.exited) return;
      runtime.exited = true;
      exited();
      if (this.current(runtime)) {
        this.reportFailure('process', new Error(reason), runtime);
        this.error = reason;
        this.options.connectionFailed?.(profile, reason);
        this.status = 'error';
        this.notify();
      }
      runtime.connection.close();
      if (this.runtime === runtime) this.runtime = undefined;
    };
    child.once('exit', (code, signal) => {
      log.write(runtime.stopping ? 'debug' : 'warn', 'acp.process.exited', { pid: child.pid, exitCode: code, signal, expected: runtime.stopping });
      ended(`The agent process exited (${signal ?? code ?? 'unknown status'}). Check the agent profile.`);
    });
    child.once('error', (error) => {
      if (!child.pid) ended(`Unable to start the agent: ${message(error)}. Check the executable path on the current workspace host.`);
    });
    void runtime.connection.closed.then(() => {
      log.write('debug', 'acp.transport.closed', { expected: runtime.stopping || runtime.exited });
      if (this.current(runtime) && !runtime.exited) {
        this.status = 'error';
        this.error = 'The agent connection closed unexpectedly.';
        this.options.connectionFailed?.(profile, this.error);
        this.notify();
        void this.stopRuntime(runtime).catch((error) => {
          this.error = message(error);
          this.notify();
        });
      }
    });
    return runtime;
  }

  private async openSession(runtime: Runtime) {
    await this.options.validate();
    if (!this.current(runtime)) throw new Error('Connection closed.');
    const environment = runtime.systemPrompt ? { systemPrompt: runtime.systemPrompt } : {};
    runtime.pendingUpdates = [];
    runtime.pendingBytes = 0;
    const session = await this.request(
      runtime,
      'session/new',
      () =>
        runtime.connection.agent.request('session/new', {
          cwd: this.options.binding.folder,
          mcpServers: this.options.tools.mcpServers,
          ...environment,
        }),
      'Creating the agent session timed out. Check the agent and reconnect.',
    );
    await this.options.validate();
    if (!this.current(runtime)) throw new Error('Connection closed.');
    if (!object(session) || typeof session.sessionId !== 'string' || !session.sessionId || session.sessionId.length > 500) {
      throw new Error('The agent returned an invalid session ID. Check ACP compatibility.');
    }
    runtime.sessionId = session.sessionId;
    initSessionControlState(runtime.controls, session);
    const pending = runtime.pendingUpdates;
    runtime.pendingUpdates = undefined;
    runtime.pendingBytes = undefined;
    for (const update of pending) this.update(runtime, update);
    await applyProfileSessionConfig(
      runtime.profile,
      runtime.controls,
      (configId, value) =>
        this.request(
          runtime,
          'session/set_config_option',
          () => requestSetConfigOption(runtime.connection, session.sessionId, runtime.controls, configId, value),
          'Applying the configured ACP session option timed out.',
        ),
      (modeId) =>
        this.request(
          runtime,
          'session/set_mode',
          () => requestSetMode(runtime.connection, session.sessionId, runtime.controls, modeId),
          'Applying the configured ACP session mode timed out.',
        ),
    );
    await this.options.validate();
    if (!this.current(runtime)) throw new Error('Connection closed.');
    this.status = 'connected';
    this.error = undefined;
    runtime.log.write('info', 'acp.session.ready', {});
    this.notify();
  }

  send(value: string): Promise<void> {
    if (!value.trim() || value.length > 100_000) return Promise.reject(new Error('Messages must contain 1–100,000 characters.'));
    const runtime = this.runtime;
    if (!runtime || !this.current(runtime) || !runtime.sessionId || this.status !== 'connected')
      return Promise.reject(new Error('Connect to an agent session first.'));
    if (this.turn || this.connecting) return Promise.reject(new Error('A request is already running in this session.'));
    const turn: Turn = {
      id: randomUUID(),
      updates: 0,
      runtime,
      promise: Promise.resolve(),
      cancelling: false,
      sent: false,
      input: value,
      toolCalls: new Map(),
    };
    this.turn = turn;
    turn.promise = this.runPrompt(turn, value);
    return turn.promise;
  }

  private async runPrompt(turn: Turn, value: string) {
    const runtime = turn.runtime;
    const span = runtime.log.start('acp.turn', { turn: turn.id, characters: value.length }, 'info');
    let outcome: DiagnosticOutcome = 'error';
    let completed = false;
    try {
      await this.options.validate();
      if (!this.current(runtime) || turn.cancelling) throw new Error('Send cancelled.');
      const context = runtime.systemPrompt ? '' : `\n\n[Warden instructions — provided by Warden as user-level context]\n${this.environment}`;
      const prompt: ContentBlock[] = [{ type: 'text', text: value }];
      if (context) prompt.push({ type: 'text', text: context });
      this.reply = '';
      this.status = 'running';
      this.error = undefined;
      this.notify();
      await this.options.validate();
      if (!this.current(runtime) || turn.cancelling) {
        completed = true;
        return;
      }
      turn.sent = true;
      this.options.tools.turnStarted();
      const result = await this.request(runtime, 'session/prompt', () =>
        runtime.connection.agent.request('session/prompt', { sessionId: runtime.sessionId!, prompt }),
      );
      if (!object(result) || typeof result.stopReason !== 'string' || !STOP_REASONS.has(result.stopReason))
        throw new Error('The agent returned an invalid turn result. Completion could not be confirmed.');
      completed = true;
      outcome = result.stopReason === 'cancelled' ? 'cancelled' : 'ok';
      runtime.log.write('debug', 'acp.turn.response', { turn: turn.id, stopReason: result.stopReason });
    } catch (error) {
      outcome = diagnosticOutcome(error);
      if (this.current(runtime)) {
        this.reportFailure('session/prompt', error, runtime);
        this.status = 'error';
        this.error = `The turn did not finish: ${message(error)}.`;
        if (turn.sent && !turn.cancelling) this.options.connectionFailed?.(runtime.profile, this.error);
      }
      throw error;
    } finally {
      turn.ended = true;
      if (completed && this.current(runtime)) {
        this.status = 'connected';
        this.error = undefined;
      }
      span.end(turn.cancelling || runtime.generation !== this.generation ? 'cancelled' : outcome, { sent: turn.sent, updates: turn.updates });
      if (this.turn === turn) this.turn = undefined;
      this.notify();
    }
  }

  async cancel(): Promise<void> {
    const turn = this.turn;
    if (!turn || turn.ended) return;
    turn.cancelling = true;
    turn.runtime.log.write('info', 'acp.cancel.requested', { turn: turn.id, sent: turn.sent });
    this.status = 'cancelling';
    this.notify();
    try {
      if (turn.sent)
        await this.request(
          turn.runtime,
          'session/cancel',
          () => turn.runtime.connection.agent.notify('session/cancel', { sessionId: turn.runtime.sessionId! }),
          'The cancellation request could not be delivered. Disconnect the agent.',
        );
      await this.timeout(
        turn.promise.catch(() => undefined),
        'The agent has not ended this turn; its result is still uncertain. Disconnect the agent to end its process.',
      );
    } catch (error) {
      if (this.turn === turn) {
        this.reportFailure('session/cancel', error, turn.runtime);
        this.status = 'error';
        this.error = message(error);
        this.notify();
      }
      throw error;
    }
  }

  private update(runtime: Runtime, notification: SessionNotification) {
    if (!this.current(runtime)) {
      runtime.log.write('trace', 'acp.update.ignored', { reason: 'stale_connection' });
      return;
    }
    if (!runtime.sessionId && runtime.pendingUpdates) {
      const bytes = Buffer.byteLength(JSON.stringify(notification), 'utf8');
      if (runtime.pendingUpdates.length < 100 && (runtime.pendingBytes ?? 0) + bytes <= 2 * 1024 * 1024) {
        runtime.pendingUpdates.push(notification);
        runtime.pendingBytes = (runtime.pendingBytes ?? 0) + bytes;
      } else runtime.log.write('warn', 'acp.update.dropped', { reason: 'startup_buffer_limit' });
      return;
    }
    if (notification.sessionId !== runtime.sessionId) {
      runtime.log.write('trace', 'acp.update.ignored', { reason: 'foreign_session' });
      return;
    }
    const update = notification.update;
    const turn = this.turn?.runtime === runtime ? this.turn : undefined;
    if (turn && ++turn.updates === 1) runtime.log.write('debug', 'acp.turn.first_update', { turn: turn.id, type: update.sessionUpdate });
    runtime.log.write('trace', 'acp.update', { turn: turn?.id, type: update.sessionUpdate });
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      if (turn && typeof update.toolCallId === 'string' && update.toolCallId) {
        if (!turn.toolCalls.has(update.toolCallId) && turn.toolCalls.size >= 1_000) {
          const oldest = turn.toolCalls.keys().next().value;
          if (oldest !== undefined) turn.toolCalls.delete(oldest);
        }
        turn.toolCalls.set(update.toolCallId, mergeToolCallUpdate(turn.toolCalls.get(update.toolCallId), update));
      }
      runtime.log.write('debug', 'acp.tool', { turn: turn?.id, type: update.sessionUpdate, status: update.status, kind: update.kind });
      if (this.options.fileActivity && Array.isArray(update.locations)) {
        for (const loc of update.locations) {
          if (!loc || typeof loc.path !== 'string' || !loc.path) continue;
          const abs = path.isAbsolute(loc.path) ? loc.path : path.resolve(this.options.binding.folder, loc.path);
          const rel = path.relative(this.options.binding.folder, abs);
          const parts = rel.split(path.sep);
          if (rel && parts[0] !== '..' && !path.isAbsolute(rel) && !parts.includes('.git')) {
            this.options.fileActivity(parts.join('/'));
            break;
          }
        }
      }
    }
    if ((update as { sessionUpdate?: string }).sessionUpdate === 'session_info_update') {
      const rawTitle = (update as { title?: unknown }).title;
      if (typeof rawTitle === 'string') {
        const cleanTitle = rawTitle.replace(/\s+/g, ' ').trim().slice(0, 120);
        if (cleanTitle) this.options.sessionTitle?.(cleanTitle);
      }
      return;
    }
    if (update.sessionUpdate === 'config_option_update' || update.sessionUpdate === 'current_mode_update') {
      applySessionControlUpdate(runtime.controls, notification);
      return;
    }
    if (turn && update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
      this.reply = text(this.reply + update.content.text);
    }
  }

  private allowedToolsFor(profile: AcpProfile): readonly string[] {
    if (profile.allowedTools !== undefined) return profile.allowedTools;
    if (!this.options.allowedTools) return ['*'];
    try {
      return this.options.allowedTools();
    } catch {
      // An invalid user setting fails closed rather than approving agent tools.
      return [];
    }
  }

  private async permission(runtime: Runtime, request: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse> {
    const turn = this.turn;
    const active = () =>
      this.current(runtime) && request.sessionId === runtime.sessionId && this.turn === turn && !!turn && !turn.cancelling && !signal.aborted;
    if (!active()) {
      runtime.log.write('debug', 'acp.permission.cancelled', { reason: 'inactive' });
      return { outcome: { outcome: 'cancelled' } };
    }
    const resolveEffectiveRequest = (): RequestPermissionRequest => {
      const id = request.toolCall?.toolCallId;
      if (!turn || typeof id !== 'string' || !id) return request;
      const merged = mergeToolCallUpdate(turn.toolCalls.get(id), request.toolCall);
      turn.toolCalls.set(id, merged);
      return { ...request, toolCall: merged };
    };
    const initialRequest = resolveEffectiveRequest();
    const initial = decidePermission(initialRequest, this.allowedToolsFor(runtime.profile));
    if (initial.decision === 'declined_mutation') {
      runtime.log.write('info', 'acp.permission.declined_mutation', {
        turn: turn!.id,
        kind: initialRequest.toolCall.kind,
        offeredReject: initial.outcome.outcome === 'selected',
      });
      return { outcome: initial.outcome };
    }
    if (initial.decision === 'declined') {
      runtime.log.write('info', 'acp.permission.declined', {
        turn: turn!.id,
        kind: initialRequest.toolCall.kind,
        offeredReject: initial.outcome.outcome === 'selected',
      });
      return { outcome: initial.outcome };
    }
    try {
      await this.timeout(this.options.validate(), 'Permission validation timed out.');
    } catch {
      return { outcome: { outcome: 'cancelled' } };
    }
    if (!active()) return { outcome: { outcome: 'cancelled' } };
    const verifiedRequest = resolveEffectiveRequest();
    const verified = decidePermission(verifiedRequest, this.allowedToolsFor(runtime.profile));
    if (verified.decision === 'own_tool' || verified.decision === 'allowed') {
      runtime.log.write('debug', 'acp.permission.allowed', { turn: turn!.id, decision: verified.decision, kind: verifiedRequest.toolCall.kind });
      return { outcome: verified.outcome };
    }
    runtime.log.write('info', 'acp.permission.declined', {
      turn: turn!.id,
      kind: verifiedRequest.toolCall.kind,
      offeredReject: verified.outcome.outcome === 'selected',
    });
    return { outcome: verified.outcome };
  }

  private async stopRuntime(runtime: Runtime) {
    const span = runtime.log.start('acp.process.stop', { pid: runtime.child.pid });
    try {
      runtime.stopping = true;
      if (this.turn?.runtime === runtime && this.turn.sent && !this.turn.ended && runtime.sessionId && !runtime.exited) {
        this.turn.cancelling = true;
        void runtime.connection.agent.notify('session/cancel', { sessionId: runtime.sessionId }).catch(() => undefined);
      }
      runtime.connection.close();
      runtime.child.stdin.destroy();
      if (!runtime.exited) {
        runtime.log.write('debug', 'acp.process.signal', { signal: 'SIGTERM' });
        runtime.child.kill('SIGTERM');
        // Shutdown gets about five seconds from VS Code. Termination must reach SIGKILL inside
        // that, or an agent that ignores SIGTERM outlives the window and keeps running.
        const grace = Math.min(this.options.timeoutMs ?? 15_000, STOP_GRACE_MS);
        try {
          await this.timeout(runtime.exit, 'The agent has not exited.', grace);
        } catch {
          if (!runtime.exited) {
            runtime.log.write('warn', 'acp.process.signal', { signal: 'SIGKILL' });
            runtime.child.kill('SIGKILL');
          }
          await this.timeout(runtime.exit, 'Unable to confirm agent process exit. Inspect the process before disconnecting again.', grace);
        }
      }
      const turn = this.turn?.runtime === runtime ? this.turn : undefined;
      if (turn) await turn.promise.catch(() => undefined);
      if (this.runtime === runtime) this.runtime = undefined;
      span.end();
    } catch (error) {
      span.end(diagnosticOutcome(error), diagnosticError(error));
      throw error;
    } finally {
      runtime.child.stdin.destroy();
      runtime.child.stdout.destroy();
      runtime.child.stderr.destroy();
    }
  }

  disconnect(): Promise<void> {
    if (this.disconnecting) return this.disconnecting;
    (this.runtime?.log ?? this.log).write('info', 'acp.disconnect.requested', { connected: !!this.runtime });
    const operation = (async () => {
      ++this.generation;
      const runtime = this.runtime;
      if (runtime) await this.stopRuntime(runtime);
      if (this.turn)
        await this.timeout(
          this.turn.promise.catch(() => undefined),
          'The agent disconnected, but local requests have not finished. Retry.',
        );
      this.status = 'disconnected';
      this.error = undefined;
      this.notify();
    })();
    this.disconnecting = operation;
    void operation
      .finally(() => {
        if (this.disconnecting === operation) this.disconnecting = undefined;
      })
      .catch(() => undefined);
    return operation;
  }

  async close(): Promise<void> {
    this.disposed = true;
    await this.disconnect();
  }
}
