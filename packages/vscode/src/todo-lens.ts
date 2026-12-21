import * as vscode from 'vscode';
import { findTodos } from '@warden/shared';

// Scanning is a regular expression per line on every edit; generated and minified files are skipped.
const maxLength = 500_000;

export interface TodoLensState {
  available: boolean;
  multiRunEnabled: boolean;
  multiRunCount: number;
}

/** Offers single-run and Multi-Run actions for each TODO or FIXME comment while an agent is available. */
export class TodoLens implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.changed.event;
  private snapshot: TodoLensState = { available: false, multiRunEnabled: false, multiRunCount: 0 };

  constructor(private readonly readState: () => TodoLensState) {}

  refresh() {
    const next = this.readState();
    if (
      next.available === this.snapshot.available &&
      next.multiRunEnabled === this.snapshot.multiRunEnabled &&
      next.multiRunCount === this.snapshot.multiRunCount
    ) {
      return;
    }
    this.snapshot = next;
    this.changed.fire();
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    if (!this.snapshot.available || document.getText().length > maxLength) return [];
    const { multiRunEnabled, multiRunCount } = this.snapshot;
    const lenses: vscode.CodeLens[] = [];
    for (const todo of findTodos(document.getText())) {
      const range = new vscode.Range(todo.line, 0, todo.line, 0);
      if (multiRunCount > 0 && multiRunEnabled) {
        lenses.push(
          new vscode.CodeLens(range, {
            title: `Implement with Warden (${multiRunCount}×)`,
            command: 'warden.implementTodo',
            arguments: [document.uri, todo.line, true],
          }),
          new vscode.CodeLens(range, {
            title: 'Single Run',
            command: 'warden.implementTodo',
            arguments: [document.uri, todo.line, false],
          }),
        );
      } else if (multiRunCount > 0) {
        lenses.push(
          new vscode.CodeLens(range, {
            title: 'Implement with Warden',
            command: 'warden.implementTodo',
            arguments: [document.uri, todo.line, false],
          }),
          new vscode.CodeLens(range, {
            title: `Multi-Run (${multiRunCount}×)`,
            command: 'warden.implementTodoMulti',
            arguments: [document.uri, todo.line],
          }),
        );
      } else {
        lenses.push(
          new vscode.CodeLens(range, {
            title: 'Implement with Warden',
            command: 'warden.implementTodo',
            arguments: [document.uri, todo.line],
          }),
        );
      }
    }
    return lenses;
  }

  dispose() {
    this.changed.dispose();
  }
}
