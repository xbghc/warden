import * as vscode from 'vscode';
import { findTodos } from '@warden/shared';

// Scanning is a regular expression per line on every edit; generated and minified files are skipped.
const maxLength = 500_000;

/** Offers a task for each TODO or FIXME comment in the user's own files while an agent is available. */
export class TodoLens implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.changed.event;
  private ready = false;

  constructor(private readonly available: () => boolean) {}

  refresh() {
    const ready = this.available();
    if (ready === this.ready) return;
    this.ready = ready;
    this.changed.fire();
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    if (!this.ready || document.getText().length > maxLength) return [];
    return findTodos(document.getText()).map(
      (todo) =>
        new vscode.CodeLens(new vscode.Range(todo.line, 0, todo.line, 0), {
          title: 'Implement with Warden',
          command: 'warden.implementTodo',
          arguments: [document.uri, todo.line],
        }),
    );
  }

  dispose() {
    this.changed.dispose();
  }
}
