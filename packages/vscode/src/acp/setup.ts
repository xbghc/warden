import * as vscode from 'vscode';
import { AcpReadinessCheck, acpErrorDiagnostic, parseAcpProfiles, parseAllowedTools, parseMultiRunAgents } from '@warden/engine';
import type { AcpProfile, MultiRunSlot, PerformanceLog } from '@warden/engine';
import { DiagnosticLog, diagnosticError } from '@warden/shared';

function profileValue() {
  const inspected = vscode.workspace.getConfiguration('warden').inspect<unknown>('acpAgents');
  return inspected?.globalValue === undefined ? inspected?.defaultValue : inspected.globalValue;
}

export function readAcpProfiles() {
  // Even a hand-edited workspace setting cannot supply an executable command.
  return parseAcpProfiles(profileValue());
}

export function readAllowedTools(): string[] {
  const inspected = vscode.workspace.getConfiguration('warden').inspect<unknown>('acpAllowedTools');
  // A folder's own settings cannot expand tool approvals configured in User or Remote User settings.
  const value = inspected?.globalValue === undefined ? inspected?.defaultValue : inspected.globalValue;
  return value === undefined ? ['*'] : parseAllowedTools(value);
}

export function readMultiRunAgents(): MultiRunSlot[] {
  const inspected = vscode.workspace.getConfiguration('warden').inspect<unknown>('multiRunAgents');
  // Multi-run agent selection and prompts come only from User or Remote User settings.
  const value = inspected?.globalValue === undefined ? inspected?.defaultValue : inspected.globalValue;
  return value === undefined ? [] : parseMultiRunAgents(value);
}

/** Connects to the profile the user configured. Warden writes no profile itself: executable configuration is the user's. */
export class AcpAgentSetup implements vscode.Disposable {
  private closed = false;
  readonly readiness: AcpReadinessCheck;
  private readonly configurationChanged: vscode.Disposable;
  private checking?: Promise<void>;
  private started = false;
  private revision = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private selection?: vscode.CancellationTokenSource;
  private readonly automatic = new Set<Promise<void>>();
  private preferredId?: string;
  private connectionPending = false;

  constructor(
    private readonly directory: () => string | undefined,
    private readonly changed: () => void,
    private readonly state: vscode.Memento,
    performance?: PerformanceLog,
    private readonly log = new DiagnosticLog(),
  ) {
    this.preferredId = state.get<string>('warden.acpProfile');
    this.readiness = new AcpReadinessCheck(
      () => {
        if (!this.closed) changed();
      },
      undefined,
      performance,
      log,
    );
    this.configurationChanged = vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('warden.acpAgents')) this.scheduleConnection();
      else if (event.affectsConfiguration('warden.acpAllowedTools') && !this.closed) this.changed();
    });
  }

  start() {
    if (this.started || this.closed) return;
    this.started = true;
    this.scheduleConnection();
  }

  get connecting() {
    return this.connectionPending || this.readiness.snapshot().status === 'checking';
  }

  private scheduleConnection() {
    if (this.closed) return;
    const revision = ++this.revision;
    this.log.write('debug', 'acp.connection.scheduled', { revision, started: this.started });
    clearTimeout(this.reconnectTimer);
    this.selection?.cancel();
    // Waiting for the coalesced startup attempt is still loading, not a request for setup.
    this.connectionPending = this.started;
    void this.readiness.reset().catch((error) => this.log.write('error', 'acp.reset.failed', diagnosticError(error)));
    if (!this.started) return;
    // A settings save can emit several changes. Retire the old connection immediately,
    // then start only the latest valid user configuration without opening a picker.
    this.reconnectTimer = setTimeout(() => {
      const pending = this.connectAutomatically(revision).finally(() => {
        if (this.closed || revision !== this.revision) return;
        this.connectionPending = false;
        this.changed();
      });
      this.automatic.add(pending);
      void pending.then(
        () => this.automatic.delete(pending),
        () => this.automatic.delete(pending),
      );
    }, 300);
  }

  private async connectAutomatically(revision: number) {
    if (this.closed || revision !== this.revision || !vscode.workspace.isTrusted) {
      this.log.write('debug', 'acp.connection.skipped', { revision, reason: this.closed ? 'closed' : revision !== this.revision ? 'replaced' : 'untrusted' });
      return;
    }
    let profiles: AcpProfile[];
    try {
      profiles = readAcpProfiles();
      readAllowedTools();
    } catch (error) {
      this.log.write('warn', 'acp.configuration.invalid', { ...diagnosticError(error), diagnostic: acpErrorDiagnostic(error) });
      return;
    }
    const profile = profiles.find((item) => item.id === this.preferredId) ?? profiles[0];
    const cwd = this.directory();
    if (!profile || !cwd) {
      this.log.write('info', 'acp.connection.skipped', { reason: !profile ? 'no_profile' : 'no_workspace' });
      return;
    }
    await this.readiness.check(profile, cwd);
    this.rememberConnection(revision);
  }

  private rememberConnection(revision: number) {
    const connected = this.readiness.snapshot();
    if (this.closed || revision !== this.revision || connected.status !== 'ready' || !connected.profile) return;
    this.preferredId = connected.profile.id;
    void this.state
      .update('warden.acpProfile', this.preferredId)
      .then(undefined, (error) => this.log.write('warn', 'acp.selection.save.failed', diagnosticError(error)));
  }

  check(profileId?: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (!this.checking) {
      clearTimeout(this.reconnectTimer);
      this.connectionPending = true;
      const revision = ++this.revision;
      this.selection = new vscode.CancellationTokenSource();
      this.checking = this.checkAgent(revision, profileId).finally(() => {
        this.selection?.dispose();
        this.selection = undefined;
        this.checking = undefined;
        if (revision === this.revision) this.connectionPending = false;
        if (!this.closed) this.changed();
      });
    }
    return this.checking;
  }

  private async checkAgent(revision: number, profileId?: string) {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace first.');
    const profiles = readAcpProfiles();
    readAllowedTools();
    if (!profiles.length) {
      await vscode.commands.executeCommand('workbench.action.openSettings', 'warden.acpAgents');
      return;
    }
    const cwd = this.directory();
    if (!cwd) throw new Error('Open a workspace folder before checking the agent.');
    const state = this.readiness.snapshot();
    if (!profileId && state.status === 'authentication_required' && state.authMethods?.length) {
      const choice = await vscode.window.showQuickPick(
        [
          ...state.authMethods.map((method) => ({ label: method.name, description: method.description, methodId: method.id })),
          { label: 'I Have Signed In — Reconnect', description: 'Reconnect after signing in externally.', methodId: undefined },
        ],
        { title: 'Authenticate Agent' },
        this.selection?.token,
      );
      if (!choice || this.closed || revision !== this.revision) return;
      if (choice.methodId) {
        await this.readiness.authenticate(choice.methodId);
        this.rememberConnection(revision);
        return;
      }
    }
    const profile = profileId
      ? profiles.find((item) => item.id === profileId)
      : profiles.length === 1
        ? profiles[0]
        : (
            await vscode.window.showQuickPick(
              profiles.map((profile) => ({ label: profile.label, description: profile.id, profile })),
              { title: 'Connect ACP' },
              this.selection?.token,
            )
          )?.profile;
    if (!profile || this.closed || revision !== this.revision) return;
    // A picker can outlive a settings edit; never check an obsolete executable.
    const current = readAcpProfiles().find((item) => item.id === profile.id);
    if (!current || JSON.stringify(current) !== JSON.stringify(profile)) throw new Error('Agent settings changed. Check the current profile again.');
    await this.readiness.check(current, cwd);
    this.rememberConnection(revision);
  }

  disconnect() {
    this.log.write('info', 'acp.disconnect.requested');
    ++this.revision;
    clearTimeout(this.reconnectTimer);
    this.connectionPending = false;
    this.selection?.cancel();
    return this.readiness.reset();
  }

  dispose() {
    this.closed = true;
    ++this.revision;
    clearTimeout(this.reconnectTimer);
    this.selection?.cancel();
    this.configurationChanged.dispose();
    void this.readiness.close().catch((error) => this.log.write('error', 'acp.close.failed', diagnosticError(error)));
  }

  async close() {
    this.dispose();
    await this.readiness.close();
    await Promise.allSettled([...this.automatic, this.checking]);
  }
}
