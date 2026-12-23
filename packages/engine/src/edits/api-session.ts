import Anthropic from '@anthropic-ai/sdk';
import type { AcpBinding, AcpStatus, DiagnosticLog } from '@warden/shared';
import { EditAgent } from './agent.js';
import type { EditSession } from './session.js';

export interface ApiSessionOptions {
  binding: AcpBinding;
  model: string;
  edits: EditSession;
  instructions?: string;
  /** Created on first use, so a missing credential is reported on the task that needs it. */
  client(): Anthropic;
  validate(): Promise<void>;
  changed(): void;
  fileActivity?(relativePath: string): void;
  log?: DiagnosticLog;
}

const MAX_REPLY = 256_000;

/** A task's one-turn run over the Anthropic Messages API. There is no agent process and no permission request. */
export class ApiSession {
  private status: AcpStatus = 'disconnected';
  private error?: string;
  private reply = '';
  private agent?: EditAgent;
  private turn?: AbortController;
  private disposed = false;

  constructor(private readonly options: ApiSessionOptions) {}

  currentStatus(): AcpStatus {
    return this.status;
  }
  lastError(): string | undefined {
    return this.error;
  }
  lastReply(): string {
    return this.reply;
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
    this.options.changed();
  }

  async connect(): Promise<void> {
    if (this.disposed) throw new Error('This task session is closed.');
    if (this.turn) return;
    this.agent ??= new EditAgent({
      client: this.options.client(),
      model: this.options.model,
      root: this.options.binding.folder,
      session: this.options.edits,
      ...(this.options.instructions ? { instructions: this.options.instructions } : {}),
      log: this.options.log,
      onText: (delta) => {
        if (this.reply.length < MAX_REPLY) this.reply = (this.reply + delta).slice(0, MAX_REPLY);
      },
      onTool: ({ name, input }) => {
        if (name === 'read_file' && input && typeof input === 'object' && typeof (input as { path?: unknown }).path === 'string') {
          const clean = (input as { path: string }).path.replace(/\\/g, '/').replace(/^\.\//, '').trim();
          if (clean && !clean.startsWith('..')) this.options.fileActivity?.(clean);
        }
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
    this.reply = '';
    this.status = 'running';
    this.error = undefined;
    this.options.changed();
    try {
      await this.agent.send(text, turn.signal);
      this.status = 'connected';
    } catch (error) {
      this.status = turn.signal.aborted ? 'connected' : 'error';
      if (!turn.signal.aborted) {
        this.error = this.describe(error);
        throw error;
      }
    } finally {
      this.turn = undefined;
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
    this.options.changed();
  }

  async close(): Promise<void> {
    this.disposed = true;
    await this.disconnect();
  }
}
