import { randomUUID } from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import type { AcpBinding, AcpMessage, AcpRecord, AcpSnapshot, AcpStatus } from '@warden/shared';
import type { DiagnosticLog } from '@warden/shared';
import type { AcpStorage } from '../acp/contracts.js';
import { EditAgent } from './agent.js';
import type { EditSession } from './session.js';

/** The synthetic profile under which Task Chat shows a Messages API conversation. */
export const API_PROFILE_ID = 'anthropic';

export interface ApiSessionOptions {
  binding: AcpBinding;
  model: string;
  storage: AcpStorage;
  edits: EditSession;
  /** Created on first use, so a missing credential is reported in the chat that needs it. */
  client(): Anthropic;
  validate(): Promise<void>;
  changed(): void;
  log?: DiagnosticLog;
}

const MAX_MESSAGES = 2_000;
const unavailable = () => Promise.reject(new Error('This is not available for a Messages API conversation.'));

/**
 * A task conversation with the Messages API, presented to Task Chat in the same shape as an ACP
 * session. There is no agent process and no permission request: the model has only Warden's tools.
 * The transcript is saved; the model's own context starts again after the window reloads.
 */
export class ApiSession {
  private record: AcpRecord;
  private status: AcpStatus = 'disconnected';
  private error?: string;
  private agent?: EditAgent;
  private turn?: AbortController;
  private initialized?: Promise<void>;
  private saves: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(private readonly options: ApiSessionOptions) {
    this.record = this.emptyRecord();
  }

  private emptyRecord(): AcpRecord {
    return {
      schemaVersion: 1,
      id: randomUUID(),
      binding: { ...this.options.binding },
      profileId: API_PROFILE_ID,
      agentName: this.options.model,
      canLoad: false,
      messages: [],
      updatedAt: new Date().toISOString(),
    };
  }

  initialize(): Promise<void> {
    this.initialized ??= (async () => {
      const saved = await this.options.storage.load();
      if (saved) this.record = { ...saved, binding: { ...this.options.binding } };
    })();
    return this.initialized;
  }

  snapshot(): AcpSnapshot {
    return { record: structuredClone(this.record), status: this.status, error: this.error, permissions: [], authMethods: [] };
  }
  currentStatus(): AcpStatus {
    return this.status;
  }
  hasOpenTurn(): boolean {
    return !!this.turn;
  }
  isBusy(): boolean {
    return !!this.turn;
  }
  process(): undefined {
    return undefined;
  }
  retitle(title: string) {
    this.options.binding = { ...this.options.binding, title };
    this.record.binding = { ...this.record.binding, title };
    this.options.changed();
  }

  async connect(): Promise<void> {
    if (this.disposed) throw new Error('This task conversation is closed.');
    await this.initialize();
    if (this.turn) return;
    this.agent ??= new EditAgent({
      client: this.options.client(),
      model: this.options.model,
      root: this.options.binding.repository,
      session: this.options.edits,
      log: this.options.log,
      onText: (delta) => this.append('agent', delta),
      onTool: ({ name, input, result }) => {
        const target = (input as { path?: unknown; id?: unknown } | null)?.path ?? (input as { id?: unknown } | null)?.id;
        this.push({
          id: randomUUID(),
          role: 'tool',
          text: [name, target].filter((part) => part !== undefined).join(' '),
          status: result.isError ? 'failed' : 'completed',
        });
      },
    });
    this.status = 'connected';
    this.error = undefined;
    this.options.changed();
  }

  async send(text: string): Promise<void> {
    if (!text.trim() || text.length > 100_000) throw new Error('Messages must contain 1–100,000 characters.');
    if (!this.agent || this.status !== 'connected') throw new Error('Connect first.');
    await this.options.validate();
    const turn = new AbortController();
    this.turn = turn;
    this.status = 'running';
    this.error = undefined;
    this.push({ id: randomUUID(), role: 'user', text });
    try {
      await this.agent.send(text, turn.signal);
      this.status = 'connected';
    } catch (error) {
      // A stopped turn is the user's own action, not a failure to show.
      this.status = turn.signal.aborted ? 'connected' : 'error';
      if (!turn.signal.aborted) this.error = this.describe(error);
      if (!turn.signal.aborted) throw error;
    } finally {
      this.turn = undefined;
      await this.persist();
      this.options.changed();
    }
  }

  private describe(error: unknown): string {
    if (error instanceof Anthropic.AuthenticationError)
      return 'The Anthropic API rejected the credentials. Set ANTHROPIC_API_KEY or run `ant auth login`, then reload.';
    if (error instanceof Anthropic.RateLimitError) return 'The Anthropic API rate limit was reached. Try again shortly.';
    if (error instanceof Anthropic.APIError) return `The Anthropic API returned an error (${error.status ?? 'no status'}): ${error.message}`;
    return error instanceof Error ? error.message : String(error);
  }

  async cancel(): Promise<void> {
    if (!this.turn) return;
    this.status = 'cancelling';
    this.options.changed();
    this.turn.abort();
  }

  async disconnect(): Promise<void> {
    this.turn?.abort();
    this.agent = undefined;
    this.status = 'disconnected';
    await this.saves;
    this.options.changed();
  }

  /** The edit list is the task's and stays; only the conversation starts again. */
  async newConversation(): Promise<void> {
    if (this.turn) throw new Error('Stop the current turn first.');
    await this.initialize();
    if (this.record.messages.length) await this.options.storage.archive(this.record);
    this.record = this.emptyRecord();
    this.agent = undefined;
    this.status = 'disconnected';
    await this.persist();
    this.options.changed();
  }

  async close(): Promise<void> {
    this.disposed = true;
    await this.disconnect();
  }

  respondPermission = unavailable;
  authenticate = unavailable;
  setConfigOption = unavailable;
  setMode = unavailable;

  private append(role: 'agent', delta: string) {
    const last = this.record.messages.at(-1);
    if (last?.role === role) last.text += delta;
    else this.push({ id: randomUUID(), role, text: delta });
    this.options.changed();
  }

  private push(message: AcpMessage) {
    this.record.messages.push(message);
    if (this.record.messages.length > MAX_MESSAGES) this.record.messages.splice(0, this.record.messages.length - MAX_MESSAGES);
    this.options.changed();
  }

  private persist(): Promise<void> {
    this.record.updatedAt = new Date().toISOString();
    const record = structuredClone(this.record);
    this.saves = this.saves.catch(() => undefined).then(() => this.options.storage.save(record));
    return this.saves.catch((error) => {
      this.error = `The conversation could not be saved: ${error instanceof Error ? error.message : String(error)}`;
    });
  }
}
