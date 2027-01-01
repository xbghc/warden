import * as vscode from 'vscode';
import { existsSync, statSync, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import {
  AcpReadinessCheck,
  acpDiagnosticSecrets,
  acpErrorDiagnostic,
  BUILTIN_MODEL_PROVIDERS,
  ensureUserConfigFile,
  loadWardenUserConfigSync,
  normalizeUserConfigObject,
  resolveModelProviderFromConfig,
  wardenConfigCandidates,
} from '@warden/engine';
import type { AcpProfile, ModelProviderConfig, MultiRunSlot, PerformanceLog, UserAgentChannel, UserConfig, UserConfigSeed } from '@warden/engine';
import { DiagnosticLog, diagnosticError } from '@warden/shared';

export type EffectiveUserConfigInspection = { ok: true; config: UserConfig } | { ok: false; message: string };

export function readUserSettingsSeed(): UserConfigSeed {
  const cfg = vscode.workspace.getConfiguration('warden');
  const globalVal = <T>(key: string): T | undefined => cfg.inspect<T>(key)?.globalValue;
  return {
    agent: globalVal('agent'),
    modelProvider: globalVal('modelProvider'),
    model: globalVal('model'),
    anthropicModel: globalVal('anthropicModel'),
    modelProviders: globalVal('modelProviders'),
    acpAgents: globalVal('acpAgents'),
    acpAllowedTools: globalVal('acpAllowedTools'),
    multiRunAgents: globalVal('multiRunAgents'),
  };
}

/**
 * Loads user-level Warden configuration from `~/.config/warden/config.json(c)` (or
 * `$XDG_CONFIG_HOME/warden/config.json(c)`), falling back to VS Code User / Remote User settings
 * when no Warden config file exists yet. Workspace/folder settings are never consulted.
 */
export function readEffectiveUserConfig(): UserConfig {
  const fromFile = loadWardenUserConfigSync();
  if (fromFile) return fromFile;

  const cfg = vscode.workspace.getConfiguration('warden');
  const globalVal = <T>(key: string) => cfg.inspect<T>(key)?.globalValue;
  return normalizeUserConfigObject(
    {
      'warden.agent': globalVal('agent'),
      'warden.modelProvider': globalVal('modelProvider'),
      'warden.model': globalVal('model'),
      'warden.anthropicModel': globalVal('anthropicModel'),
      'warden.modelProviders': globalVal('modelProviders'),
      'warden.acpAgents': globalVal('acpAgents'),
      'warden.acpAllowedTools': globalVal('acpAllowedTools'),
      'warden.multiRunAgents': globalVal('multiRunAgents'),
    },
    'VS Code User settings',
    'vscode',
  );
}

export function inspectEffectiveUserConfig(): EffectiveUserConfigInspection {
  try {
    return { ok: true, config: readEffectiveUserConfig() };
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

export function readAgentChannel(): UserAgentChannel {
  const inspected = inspectEffectiveUserConfig();
  return inspected.ok ? inspected.config.channel : 'acp';
}

export function readAnthropicModel(): string {
  const inspected = inspectEffectiveUserConfig();
  return inspected.ok ? inspected.config.anthropicModel : 'claude-haiku-5-5';
}

export function readActiveModelProvider(): ModelProviderConfig {
  const inspected = inspectEffectiveUserConfig();
  if (!inspected.ok) return BUILTIN_MODEL_PROVIDERS.anthropic!;
  return resolveModelProviderFromConfig(inspected.config);
}

export function readConfiguredDiagnosticSecrets(): string[] {
  const inspected = inspectEffectiveUserConfig();
  return acpDiagnosticSecrets(undefined, inspected.ok ? inspected.config.modelProviders : undefined);
}

export function readDefaultAcpProfileId(): string | undefined {
  const inspected = inspectEffectiveUserConfig();
  return inspected.ok ? inspected.config.defaultProfileId : undefined;
}

export function readAcpProfiles(): AcpProfile[] {
  return readEffectiveUserConfig().profiles;
}

export function readAllowedTools(): string[] {
  return readEffectiveUserConfig().allowedTools;
}

export function readMultiRunAgents(): MultiRunSlot[] {
  return readEffectiveUserConfig().multiRunAgents;
}

/** Creates `~/.config/warden/config.jsonc` if missing (seeded from any User settings) and opens it in an editor tab. */
export async function openUserConfigInEditor(): Promise<vscode.TextEditor> {
  const { path: configFile } = await ensureUserConfigFile({}, readUserSettingsSeed());
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(configFile));
  return vscode.window.showTextDocument(doc, { preview: false });
}

function configSemanticSignature(result: EffectiveUserConfigInspection): string {
  if (!result.ok) return JSON.stringify({ ok: false, message: result.message });
  const { channel, modelProvider, modelProviders, defaultProfileId, profiles, allowedTools, anthropicModel, multiRunAgents } = result.config;
  return JSON.stringify({
    ok: true,
    channel,
    modelProvider,
    modelProviders,
    defaultProfileId,
    profiles,
    allowedTools,
    anthropicModel,
    multiRunAgents,
  });
}

function normalizeWatchPath(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** Watches `~/.config/warden/config.json(c)` and fallback VS Code User settings for semantic changes. */
export class UserConfigWatcher implements vscode.Disposable {
  private readonly dirWatchers = new Map<string, FSWatcher>();
  private readonly subscriptions: vscode.Disposable[];
  private debounceTimer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private lastResult: EffectiveUserConfigInspection;
  private lastSignature: string;

  constructor(private readonly onChange: (previous: EffectiveUserConfigInspection, current: EffectiveUserConfigInspection) => void) {
    this.lastResult = inspectEffectiveUserConfig();
    this.lastSignature = configSemanticSignature(this.lastResult);
    this.syncDirectoryWatchers();
    const candidateSet = () => new Set(wardenConfigCandidates().map(normalizeWatchPath));
    this.subscriptions = [
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (doc.uri.scheme === 'file' && candidateSet().has(normalizeWatchPath(doc.uri.fsPath))) {
          this.checkNow();
        }
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('warden')) {
          this.checkNow();
        }
      }),
      vscode.window.onDidChangeWindowState((window) => {
        if (window.focused) this.checkNow();
      }),
    ];
  }

  syncDirectoryWatchers() {
    if (this.closed) return;
    const dirs = new Set(wardenConfigCandidates().map((file) => path.dirname(file)));
    for (const dir of dirs) {
      const key = normalizeWatchPath(dir);
      if (this.dirWatchers.has(key)) continue;
      try {
        if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
        const watcher = watch(dir, (_event, filename) => {
          if (!filename || /^config\.jsonc?$/i.test(String(filename))) {
            this.scheduleCheck();
          }
        });
        watcher.on('error', () => {
          watcher.close();
          this.dirWatchers.delete(key);
        });
        this.dirWatchers.set(key, watcher);
      } catch {
        // Directory may disappear concurrently; next save or window focus re-syncs.
      }
    }
  }

  private scheduleCheck() {
    if (this.closed) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      this.checkNow();
    }, 40);
  }

  checkNow() {
    if (this.closed) return;
    this.syncDirectoryWatchers();
    const next = inspectEffectiveUserConfig();
    const nextSignature = configSemanticSignature(next);
    if (nextSignature === this.lastSignature) return;
    const previous = this.lastResult;
    this.lastResult = next;
    this.lastSignature = nextSignature;
    this.onChange(previous, next);
  }

  dispose() {
    this.closed = true;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    for (const watcher of this.dirWatchers.values()) watcher.close();
    this.dirWatchers.clear();
    for (const sub of this.subscriptions) sub.dispose();
  }
}

/** Connects to the profile the user configured. Warden writes no profile itself: executable configuration is the user's. */
export class AcpAgentSetup implements vscode.Disposable {
  private closed = false;
  readonly readiness: AcpReadinessCheck;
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
  }

  start() {
    if (this.closed) return;
    if (!this.started) {
      this.started = true;
      this.scheduleConnection();
      return;
    }
    if (!this.connecting && this.readiness.snapshot().status === 'unchecked') {
      this.scheduleConnection();
    }
  }

  reconnect() {
    if (this.closed) return;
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
    let configuredDefault: string | undefined;
    try {
      const config = readEffectiveUserConfig();
      if (config.channel !== 'acp') return;
      profiles = config.profiles;
      configuredDefault = config.defaultProfileId;
    } catch (error) {
      this.log.write('warn', 'acp.configuration.invalid', { ...diagnosticError(error), diagnostic: acpErrorDiagnostic(error) });
      return;
    }
    const targetId = configuredDefault ?? this.preferredId;
    const profile = profiles.find((item) => item.id === targetId) ?? profiles[0];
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
      await openUserConfigInEditor();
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
    void this.readiness.close().catch((error) => this.log.write('error', 'acp.close.failed', diagnosticError(error)));
  }

  async close() {
    this.dispose();
    await this.readiness.close();
    await Promise.allSettled([...this.automatic, this.checking]);
  }
}
