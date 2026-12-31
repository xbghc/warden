import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { drawPlan, planStepClass } from '@warden/engine';
import { parsePlan, planStepAt } from '@warden/shared';
import type { PlanClientMessage, PlanHostMessage } from './webview/plan-protocol.js';

export interface PlanHost {
  /** The folder Warden works in. */
  folder(): string | undefined;
  /** The path of a file in that folder, with forward slashes; undefined outside it. */
  file(uri: vscode.Uri): string | undefined;
}

interface Panel {
  uri: vscode.Uri;
  webview: vscode.WebviewPanel;
  /** The plan as it was last saved. The picture and starting a step use saved text only. */
  text: string;
  drawn?: string;
  drawing?: Promise<void>;
  redraw: boolean;
  selected?: string;
}

const isPlanFile = (uri: vscode.Uri) => uri.scheme === 'file' && uri.fsPath.toLowerCase().endsWith('.d2');
const isDark = () => [vscode.ColorThemeKind.Dark, vscode.ColorThemeKind.HighContrast].includes(vscode.window.activeColorTheme.kind);

/**
 * A plan opened beside its source: the user writes D2 on the left and sees it drawn on the right. The
 * one thing Warden does with it is start a task for a step, from the button above that step.
 */
export class Plans implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly panels = new Map<string, Panel>();
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.changed.event;
  private readonly problems = vscode.languages.createDiagnosticCollection('warden-plan');
  private readonly subscriptions: vscode.Disposable[];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly host: PlanHost,
  ) {
    this.subscriptions = [
      this.changed,
      this.problems,
      vscode.languages.registerCodeLensProvider({ scheme: 'file', pattern: '**/*.d2' }, this),
      vscode.workspace.onDidSaveTextDocument((document) => this.saved(document)),
      // A file that another program wrote is reloaded without a save event.
      vscode.workspace.onDidChangeTextDocument(({ document }) => {
        if (!document.isDirty) this.saved(document);
      }),
      vscode.window.onDidChangeTextEditorSelection(({ textEditor }) => this.follow(textEditor)),
      vscode.window.onDidChangeActiveColorTheme(() => {
        for (const panel of this.panels.values()) this.draw(panel, true);
      }),
    ];
  }

  async open(target?: vscode.Uri): Promise<void> {
    const uri = target ?? vscode.window.activeTextEditor?.document.uri;
    if (!uri || !isPlanFile(uri)) throw new Error('Open a D2 file first.');
    if (!this.host.file(uri)) throw new Error('This file is outside the folder Warden works in.');
    const editor = await vscode.window.showTextDocument(uri, { preview: false });
    const existing = this.panels.get(uri.toString());
    if (existing) {
      existing.webview.reveal(undefined, true);
      return;
    }
    const dist = vscode.Uri.joinPath(this.extensionUri, 'dist');
    const webview = vscode.window.createWebviewPanel(
      'warden.plan',
      path.basename(uri.fsPath),
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      {
        enableScripts: true,
        localResourceRoots: [dist],
        retainContextWhenHidden: true,
      },
    );
    const text = editor.document.isDirty ? Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8') : editor.document.getText();
    const panel: Panel = { uri, webview, text, redraw: false };
    this.panels.set(uri.toString(), panel);
    webview.onDidDispose(() => {
      this.panels.delete(uri.toString());
      this.problems.delete(uri);
      this.changed.fire();
    });
    webview.webview.onDidReceiveMessage((message: PlanClientMessage) => void this.receive(panel, message));
    webview.webview.html = this.html(webview.webview, dist);
    this.changed.fire();
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    // A D2 file is a plan while the user has it open as one; other diagrams get no buttons.
    if (!this.panels.has(document.uri.toString())) return [];
    return parsePlan(document.getText())
      .steps.filter((step) => !step.done)
      .map(
        (step) =>
          new vscode.CodeLens(new vscode.Range(step.line, 0, step.line, 0), {
            title: '$(play) Start',
            command: 'warden.startPlanStep',
            arguments: [document.uri, step.id],
          }),
      );
  }

  private saved(document: vscode.TextDocument) {
    const panel = this.panels.get(document.uri.toString());
    if (!panel || panel.text === document.getText()) return;
    panel.text = document.getText();
    this.draw(panel);
  }

  private follow(editor: vscode.TextEditor) {
    const panel = this.panels.get(editor.document.uri.toString());
    if (!panel) return;
    // Unsaved lines have moved, so the step is looked up in the text as it is now.
    const step = planStepAt(parsePlan(editor.document.getText()).steps, editor.selection.active.line);
    if (step?.id === panel.selected) return;
    panel.selected = step?.id;
    this.post(panel, { type: 'select', step: step ? planStepClass(step.id) : undefined });
  }

  private async receive(panel: Panel, message: PlanClientMessage) {
    if (message.type === 'ready') {
      this.draw(panel, true);
      return;
    }
    const document = await vscode.workspace.openTextDocument(panel.uri);
    const step = parsePlan(document.getText()).steps.find((row) => planStepClass(row.id) === message.step);
    if (!step) return;
    const visible = vscode.window.visibleTextEditors.find((row) => row.document.uri.toString() === panel.uri.toString());
    const position = new vscode.Position(step.line, 0);
    await vscode.window.showTextDocument(document, {
      viewColumn: visible?.viewColumn ?? vscode.ViewColumn.One,
      selection: new vscode.Range(position, position),
      preview: false,
    });
  }

  private draw(panel: Panel, force = false) {
    if (force) panel.drawn = undefined;
    if (panel.drawing) {
      panel.redraw = true;
      return;
    }
    const file = this.host.file(panel.uri);
    const folder = this.host.folder();
    if (!file || !folder || panel.text === panel.drawn) return;
    panel.drawn = panel.text;
    const plan = parsePlan(panel.text);
    // D2 draws a circle of arrows without complaint, and knows nothing of what Warden cannot read.
    this.problems.set(
      panel.uri,
      plan.problems.map((problem) => {
        const severity = problem.kind === 'syntax' ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning;
        const diagnostic = new vscode.Diagnostic(new vscode.Range(problem.line, 0, problem.line, Number.MAX_SAFE_INTEGER), problem.message, severity);
        diagnostic.source = 'Warden';
        return diagnostic;
      }),
    );
    panel.drawing = drawPlan({ file, text: panel.text }, { folder, dark: isDark() })
      .then(
        (svg) =>
          this.post(panel, {
            type: 'draw',
            svg,
            steps: plan.steps.map((step) => ({
              step: planStepClass(step.id),
              title: `${step.label}${step.details ? `\n\n${step.details}` : ''}`,
            })),
            ...(panel.selected ? { selected: planStepClass(panel.selected) } : {}),
          }),
        // The last good picture stays while the user is between two versions of the plan.
        (error) => this.post(panel, { type: 'problem', message: error instanceof Error ? error.message : String(error) }),
      )
      .finally(() => {
        panel.drawing = undefined;
        if (!panel.redraw) return;
        panel.redraw = false;
        this.draw(panel);
      });
  }

  private post(panel: Panel, message: PlanHostMessage) {
    if (this.panels.get(panel.uri.toString()) === panel) void panel.webview.webview.postMessage(message);
  }

  private html(webview: vscode.Webview, dist: vscode.Uri): string {
    const nonce = randomBytes(24).toString('base64');
    const script = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'plan.js'));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'plan.css'));
    // The picture carries its own style element, fonts and icons, and no script.
    const policy = `default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; font-src data:; img-src data:; script-src 'nonce-${nonce}';`;
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><link rel="stylesheet" href="${style}"><title>Plan</title></head><body><p id="problem" role="status" hidden></p><div id="picture"></div><script nonce="${nonce}" src="${script}"></script></body></html>`;
  }

  dispose() {
    for (const panel of [...this.panels.values()]) panel.webview.dispose();
    for (const subscription of this.subscriptions) subscription.dispose();
  }
}
