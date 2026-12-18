import * as vscode from 'vscode';
import type { AcpStatus, AgentReadiness } from '@warden/shared';
import type { AgentProcess, WorkbenchState } from './model.js';

export class SettingsNode extends vscode.TreeItem {
  readonly kind = 'setting';
  process?: AgentProcess;
  children?: SettingsNode[];
  parent?: SettingsNode;
}

const connectionLabels: Record<AgentReadiness['status'], string> = {
  unchecked: 'Disconnected',
  checking: 'Connecting…',
  authentication_required: 'Authentication Required',
  ready: 'Connected',
  error: 'Connection Failed',
};

const processLabels: Record<AgentReadiness['status'] | AcpStatus, string> = {
  unchecked: 'Disconnected',
  disconnected: 'Disconnected',
  checking: 'Connecting',
  connecting: 'Connecting',
  authentication_required: 'Authentication Required',
  ready: 'Idle',
  connected: 'Idle',
  running: 'Responding',
  waiting_permission: 'Permission Required',
  cancelling: 'Stopping Turn',
  resetting: 'Starting New Session',
  error: 'Failed',
};
const processIcon = (status: AgentProcess['status']) =>
  status === 'error'
    ? 'warning'
    : status === 'waiting_permission' || status === 'authentication_required'
      ? 'bell'
      : ['checking', 'connecting', 'running', 'cancelling', 'resetting'].includes(status)
        ? 'loading~spin'
        : 'plug';

/** The view container supplies stacking, resizing, collapse and keyboard navigation. */
export class Settings implements vscode.TreeDataProvider<SettingsNode>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<SettingsNode | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  readonly view: vscode.TreeView<SettingsNode>;
  private readonly agent = this.row('acp', 'ACP', 'plug');
  private signature?: string;
  private showing?: Promise<void>;

  constructor(
    private readonly state: () => WorkbenchState,
    private readonly extensionUri: vscode.Uri,
    private readonly processes: () => AgentProcess[] = () => [],
  ) {
    this.view = vscode.window.createTreeView('warden.settings', { treeDataProvider: this });
  }

  refresh() {
    const state = this.state();
    const problem =
      state.agentConfiguration.status === 'invalid'
        ? state.agentConfiguration.message
        : ['error', 'authentication_required'].includes(state.agentReadiness.status)
          ? state.agentReadiness.message
          : undefined;
    this.view.message =
      [problem, ...state.errors.filter((error) => ['agent', 'settings'].includes(error.scope)).map((error) => error.message)].filter(Boolean).join('\n') ||
      undefined;
    const signature = JSON.stringify({
      channel: state.channel,
      model: state.model,
      configuration: state.agentConfiguration,
      readiness: state.agentReadiness,
      processes: this.processes().map((row) => [row.kind, row.pid, row.status, row.profile.label, row.kind === 'task' ? row.binding : undefined]),
    });
    if (this.signature === signature) return;
    this.signature = signature;
    this.changed.fire(undefined);
  }

  async show() {
    // Focusing the view alone leaves a previously collapsed ACP section closed.
    // Reveal the provider's existing element so VS Code need not resolve a new root.
    this.showing ??= Promise.resolve().then(() => this.view.reveal(this.agent, { select: true, focus: true, expand: true }));
    const opening = this.showing;
    try {
      await opening;
    } finally {
      if (this.showing === opening) this.showing = undefined;
    }
  }
  getTreeItem(node: SettingsNode) {
    return node;
  }
  getParent(node: SettingsNode) {
    return node.parent;
  }
  getChildren(node?: SettingsNode): SettingsNode[] {
    if (node)
      return (node.children ?? []).map((child) => {
        child.parent = node;
        return child;
      });
    const state = this.state();
    const { agentConfiguration: configuration, agentReadiness: readiness } = state;
    const configured = configuration.status === 'configured';
    const status = configured ? connectionLabels[readiness.status] : configuration.status === 'invalid' ? 'Invalid Configuration' : 'Not Configured';
    const agent = this.agent;
    agent.description = status;
    agent.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
    agent.children = [];
    const connection = this.row(
      'connection',
      readiness.profile?.label ?? 'Connection',
      readiness.status === 'checking'
        ? 'loading~spin'
        : readiness.status === 'error' || configuration.status === 'invalid'
          ? 'warning'
          : readiness.status === 'ready'
            ? 'pass'
            : 'debug-disconnect',
    );
    connection.tooltip = configuration.status === 'invalid' ? configuration.message : (readiness.message ?? 'Configure an agent on the workspace host.');
    if (readiness.profile) agent.children.push(connection);
    if (configured) {
      const checking = readiness.status === 'checking';
      const label = checking
        ? 'Cancel Connection'
        : readiness.status === 'authentication_required' && readiness.authMethods?.length
          ? 'Authenticate Agent'
          : readiness.status === 'ready'
            ? 'Reconnect ACP'
            : 'Connect ACP';
      agent.children.push(this.row('connect', label, checking ? 'debug-stop' : 'debug-restart', checking ? 'warden.cancelAgentCheck' : 'warden.checkAgent'));
      if (readiness.status === 'ready' || readiness.status === 'authentication_required')
        agent.children.push(this.row('disconnect', 'Disconnect ACP', 'debug-disconnect', 'warden.cancelAgentCheck'));
    }
    agent.children.push(this.processGroup());
    agent.children.push(
      this.row('preset', configuration.status === 'invalid' ? 'Fix Agent Configuration' : 'Choose Agent Preset', 'list-selection', 'warden.chooseAgentPreset'),
      this.row('profiles', 'Agent Profiles', 'settings-gear', 'workbench.action.openSettings', ['warden.acpAgents']),
      this.row('example', 'Custom Agent Example', 'file-code', 'vscode.open', [vscode.Uri.joinPath(this.extensionUri, 'examples', 'acp-agents.jsonc')]),
    );
    const help = this.row('guide', 'ACP Setup Guide', 'book');
    help.collapsibleState = vscode.TreeItemCollapsibleState.Collapsed;
    help.children = [
      this.row('codex-guide', 'Codex ACP Adapter', 'link-external', 'vscode.open', [vscode.Uri.parse('https://github.com/agentclientprotocol/codex-acp')]),
      this.row('opencode-guide', 'OpenCode ACP Guide', 'link-external', 'vscode.open', [vscode.Uri.parse('https://docs.opencode.ai/docs/acp/')]),
    ];
    help.tooltip =
      'Install and authenticate on the workspace host, then choose a preset. Use User or Remote User settings for custom agents, arguments and environment variables. On Windows, use a native .exe or configure an explicit launcher.';
    agent.children.push(help);
    const channel = this.row('channel', 'Agent Channel', 'radio-tower', 'workbench.action.openSettings', ['warden.agent']);
    channel.description = state.channel === 'anthropic' ? 'Anthropic API' : 'ACP';
    channel.tooltip = 'How new tasks reach their model. Existing tasks keep the channel they were created with.';
    const roots = [channel];
    if (state.channel === 'anthropic') {
      const model = this.row('model', 'Model', 'symbol-parameter', 'workbench.action.openSettings', ['warden.anthropicModel']);
      model.description = state.model;
      roots.push(model);
    }
    roots.push(agent);
    return roots;
  }

  /** Lists only this window's live processes; other windows own and end their own agents. */
  private processGroup() {
    const processes = this.processes();
    const group = this.row('agent-processes', 'Agent Processes', 'server-process');
    group.description = processes.length ? `${processes.length} running` : 'None';
    group.tooltip = 'Agent processes started by Warden in this window. Other windows list their own.';
    group.collapsibleState = processes.length ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None;
    group.children = processes.map((process) => {
      const task = process.kind === 'task' ? process.binding : undefined;
      const id = task ? `process:task:${JSON.stringify([task.repository, task.taskId])}` : 'process:workbench';
      const item = task
        ? this.row(id, task.title, processIcon(process.status), 'warden.openAgentProcessChat')
        : this.row(id, 'Workbench', processIcon(process.status), 'warden.configureAgents');
      if (task) item.command!.arguments = [item];
      item.process = process;
      item.contextValue = 'wardenAgentProcess';
      item.description = `${process.profile.label} · ${processLabels[process.status]} · PID ${process.pid}`;
      item.tooltip = [
        task ? `Folder: ${task.repository}` : 'Workbench ACP connection',
        `Started: ${new Date(process.startedAt).toLocaleString()}`,
        `Executable: ${process.profile.command}`,
      ]
        .filter(Boolean)
        .join('\n');
      return item;
    });
    return group;
  }

  private row(id: string, label: string, icon: string, command?: string, args?: unknown[]): SettingsNode {
    const node = new SettingsNode(label);
    node.id = id;
    node.iconPath = new vscode.ThemeIcon(icon);
    if (command) node.command = { command, title: label, arguments: args };
    return node;
  }
  dispose() {
    this.view.dispose();
    this.changed.dispose();
  }
}
