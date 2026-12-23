import {
  buildFileTree,
  cardsForTab,
  ComposerHistory,
  computeWorkbenchTabCounts,
  type WorkbenchBranchGroup,
  type WorkbenchCandidateCard,
  type WorkbenchClientMessage,
  type WorkbenchFileTreeNode,
  type WorkbenchHostMessage,
  type WorkbenchPlanView,
  type WorkbenchTab,
  type WorkbenchTaskCard,
  type WorkbenchViewModel,
} from './protocol.js';

declare function acquireVsCodeApi(): {
  postMessage(message: WorkbenchClientMessage): void;
};

const vscode = acquireVsCodeApi();
const post = (message: WorkbenchClientMessage) => vscode.postMessage(message);

const SVG = {
  send: `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M2.5 8h10.5M9 4l4 4-4 4" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  pr: `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="4" cy="3.5" r="1.7"/><circle cx="4" cy="12.5" r="1.7"/><circle cx="12" cy="12.5" r="1.7"/><path d="M4 5.2v5.6M12 10.8V6a2 2 0 0 0-2-2H7.5"/><path d="m9 2.3-1.7 1.7L9 5.7"/></svg>`,
  spinner: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="8" cy="8" r="5.5" stroke-opacity="0.24"/><path d="M13.5 8a5.5 5.5 0 0 0-5.5-5.5" stroke-linecap="round"/></svg>`,
  check: `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7"><path d="m3 8.5 3.2 3.2L13 5"/></svg>`,
  passFilled: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none"><circle cx="8" cy="8" r="6.3" fill="currentColor" fill-opacity="0.18" stroke="currentColor" stroke-width="1.3"/><path d="m5.2 8.2 2 2 3.8-4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  stepTodo: `<svg viewBox="0 0 16 16" width="13.5" height="13.5" fill="none" stroke="currentColor" stroke-width="1.3"><circle cx="8" cy="8" r="5.6"/></svg>`,
  stepReview: `<svg viewBox="0 0 16 16" width="13.5" height="13.5" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="5.8"/><circle cx="8" cy="8" r="2.3" fill="currentColor" stroke="none"/></svg>`,
  stop: `<svg viewBox="0 0 16 16" width="11" height="11" fill="currentColor"><rect x="3.5" y="3.5" width="9" height="9" rx="1.5"/></svg>`,
  warn: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M8 2.2 14.3 13.5H1.7L8 2.2Z" stroke-linejoin="round"/><path d="M8 6.3v3.5" stroke-linecap="round"/><circle cx="8" cy="11.7" r="0.7" fill="currentColor" stroke="none"/></svg>`,
  slash: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="5.8"/><path d="m4.2 11.8 7.6-7.6"/></svg>`,
  branch: `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="4.5" cy="3.5" r="1.6"/><circle cx="4.5" cy="12.5" r="1.6"/><circle cx="11.5" cy="5.5" r="1.6"/><path d="M4.5 5.1v5.8M11.5 7.1c0 2.5-7 1.5-7 3.8"/></svg>`,
  chevDown: `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5"><path d="m4 6 4 4 4-4"/></svg>`,
  chevRight: `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5"><path d="m6 4 4 4-4 4"/></svg>`,
  folder: `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="M2 4.2A1.2 1.2 0 0 1 3.2 3h3l1.4 1.6h5.2A1.2 1.2 0 0 1 14 5.8v6A1.2 1.2 0 0 1 12.8 13H3.2A1.2 1.2 0 0 1 2 11.8V4.2Z"/></svg>`,
  trash: `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M3 4.5h10M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5M4.5 4.5l.6 8.5a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-8.5"/></svg>`,
  edit: `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M11.5 2.5a1.4 1.4 0 0 1 2 2L5.5 12.5 2.5 13.5l1-3z"/></svg>`,
  layers: `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round"><path d="M8 2.2 14 5.3 8 8.4 2 5.3 8 2.2Z"/><path d="m2 8.2 6 3.1 6-3.1"/><path d="m2 11.1 6 3.1 6-3.1"/></svg>`,
} as const;

const TABS: readonly { id: WorkbenchTab; label: string; emptyText: string }[] = [
  {
    id: 'active',
    label: 'Active',
    emptyText: 'Enter a change above to start immediately, or click Implement with Warden above any TODO or FIXME comment.',
  },
  {
    id: 'review',
    label: 'Review',
    emptyText: 'No submissions waiting for review.',
  },
  {
    id: 'applied',
    label: 'Applied',
    emptyText: 'No applied tasks on this branch.',
  },
  {
    id: 'branches',
    label: 'Branches',
    emptyText: 'No tasks on other branches.',
  },
];

function iconSpan(name: keyof typeof SVG, extraClass = ''): HTMLSpanElement {
  const span = document.createElement('span');
  span.className = `icon${extraClass ? ` ${extraClass}` : ''}`;
  span.setAttribute('aria-hidden', 'true');
  // Fixed SVG constants only; user or agent text never enters innerHTML.
  span.innerHTML = SVG[name];
  return span;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function extensionBadge(filePath: string): string {
  const base = filePath.split('/').pop() ?? filePath;
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return 'F';
  const ext = base.slice(dot + 1).toUpperCase();
  return ext.length <= 4 ? ext : ext.slice(0, 3);
}

function appendInlineCodeText(parent: HTMLElement, text: string) {
  const codePattern = /`([^`\n]+)`/g;
  let lastIndex = 0;
  let match = codePattern.exec(text);
  while (match !== null) {
    if (match.index > lastIndex) {
      parent.append(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    parent.append(el('code', undefined, match[1]!));
    lastIndex = match.index + match[0].length;
    match = codePattern.exec(text);
  }
  if (lastIndex < text.length) {
    parent.append(document.createTextNode(text.slice(lastIndex)));
  }
}

let currentState: WorkbenchViewModel = { mode: 'loading', branch: null, cards: [], applied: [], branches: [] };
let activeTab: WorkbenchTab = 'active';
let hoveredTaskId: string | undefined;
const userSelectedCandidate = new Map<string, string>();
const pinnedCandidate = new Map<string, string>();
const autoClearedRejected = new Set<string>();
const collapsedBranches = new Set<string>();
const collapsedFolders = new Set<string>();
let nextRequest = 0;

interface ComposerController {
  readonly card: HTMLDivElement;
  readonly input: HTMLTextAreaElement;
  readonly multiRun: HTMLButtonElement;
  readonly multiRunCount: HTMLSpanElement;
  readonly send: HTMLButtonElement;
  readonly history: ComposerHistory;
  pendingRequestId?: string;
  pendingPrompt?: string;
  syncLayout(): void;
  syncMultiRun(multiOn: boolean, configuredCount: number): void;
  completeCreated(): boolean;
  completeFailed(): void;
}

function createComposerController(options: { ariaLabel: string; sendTitle: string; actionType: 'create-task' | 'create-plan-task' }): ComposerController {
  const card = el('div', 'composer-card hidden');
  const input = el('textarea', 'composer-input');
  input.rows = 1;
  input.setAttribute('aria-label', options.ariaLabel);
  const actions = el('div', 'composer-actions');
  const multiRun = el('button', 'composer-multirun');
  multiRun.type = 'button';
  const multiRunCount = el('span', 'composer-multirun__count', 'N×');
  multiRun.append(iconSpan('layers'), multiRunCount);
  multiRun.addEventListener('click', () => post({ type: 'toggle-multi-run' }));
  const send = el('button', 'composer-send');
  send.type = 'button';
  send.title = options.sendTitle;
  send.setAttribute('aria-label', options.sendTitle);
  send.append(iconSpan('send'));
  actions.append(multiRun, send);
  card.append(input, actions);

  const history = new ComposerHistory();
  const controller: ComposerController = {
    card,
    input,
    multiRun,
    multiRunCount,
    send,
    history,
    syncLayout() {
      const value = input.value;
      let multiline = value.includes('\n');
      if (!multiline && value.length > 0 && !card.classList.contains('hidden')) {
        const savedScrollTop = input.scrollTop;
        card.classList.remove('composer-card--multiline');
        const singleLineHeight = input.clientHeight || 24;
        multiline = input.scrollHeight > singleLineHeight + 4;
        card.classList.toggle('composer-card--multiline', multiline);
        if (multiline) input.scrollTop = savedScrollTop;
      } else {
        card.classList.toggle('composer-card--multiline', multiline);
      }
      const busy = !!controller.pendingRequestId;
      input.disabled = busy;
      multiRun.disabled = busy;
      send.disabled = busy || !input.value.trim();
    },
    syncMultiRun(multiOn, configuredCount) {
      multiRunCount.textContent = configuredCount > 0 ? `${configuredCount}×` : 'N×';
      multiRun.classList.toggle('composer-multirun--on', multiOn);
      multiRun.setAttribute('aria-pressed', String(multiOn));
      if (multiOn) {
        const label = `Multi-Run ON (${configuredCount} parallel candidates) — click for single agent`;
        multiRun.title = label;
        multiRun.setAttribute('aria-label', label);
      } else {
        const label =
          configuredCount > 0
            ? `Enable Multi-Run (${configuredCount} configured candidates)`
            : 'Configure warden.multiRunAgents to run multiple candidates per task';
        multiRun.title = label;
        multiRun.setAttribute('aria-label', label);
      }
    },
    completeCreated() {
      controller.pendingRequestId = undefined;
      const submitted = controller.pendingPrompt;
      controller.pendingPrompt = undefined;
      if (submitted) history.recordSubmitted(submitted);
      input.value = '';
      controller.syncLayout();
      if (document.hasFocus() && (!document.activeElement || document.activeElement === document.body)) {
        input.focus();
      }
      return true;
    },
    completeFailed() {
      controller.pendingRequestId = undefined;
      controller.pendingPrompt = undefined;
      controller.syncLayout();
      if (document.hasFocus() && (!document.activeElement || document.activeElement === document.body)) {
        input.focus();
      }
    },
  };

  let lastWidth = 0;
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver((entries) => {
      const width = Math.round(entries[0]?.contentRect.width ?? 0);
      if (width > 0 && width !== lastWidth) {
        lastWidth = width;
        controller.syncLayout();
      }
    }).observe(card);
  }

  const submit = () => {
    const prompt = input.value.trim();
    if (!prompt || controller.pendingRequestId) return;
    const requestId = `req-${++nextRequest}`;
    controller.pendingRequestId = requestId;
    controller.pendingPrompt = prompt;
    controller.syncLayout();
    post({ type: options.actionType, requestId, prompt });
  };

  input.addEventListener('pointerdown', () => history.breakChain());
  input.addEventListener('input', () => {
    history.onInput(input.value);
    controller.syncLayout();
  });
  input.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter' && (!event.shiftKey || event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      submit();
      return;
    }
    if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      if (controller.pendingRequestId) return;
      const step = history.navigate(event.key === 'ArrowUp' ? 'up' : 'down', input.value, input.selectionStart ?? 0, input.selectionEnd ?? 0);
      if (step.handled) {
        event.preventDefault();
        if (step.changed) {
          input.value = step.value;
          controller.syncLayout();
          input.setSelectionRange(step.cursor, step.cursor);
          input.scrollTop = input.scrollHeight;
        }
      }
      return;
    }
    if (
      event.key === 'ArrowLeft' ||
      event.key === 'ArrowRight' ||
      event.key === 'Home' ||
      event.key === 'End' ||
      event.key === 'PageUp' ||
      event.key === 'PageDown' ||
      ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey))
    ) {
      history.breakChain();
    }
  });
  send.addEventListener('click', submit);
  return controller;
}

// Persistent root elements so typing in either composer is never interrupted by background card updates.
const root = document.getElementById('root')!;
const container = el('div', 'workbench');
const bannerError = el('div', 'banner-error hidden');

// Setup view
const setupCard = el('div', 'setup-card hidden');
const setupText = el('div', 'setup-card__text', 'Connect an ACP agent profile in User settings to start proposing and reviewing edits.');
const setupButton = el('button', 'btn btn--primary', 'Configure ACP');
setupButton.type = 'button';
setupButton.addEventListener('click', () => post({ type: 'configure-acp' }));
setupCard.append(setupText, setupButton);

// Front Face: Task composer + segmented status tabs + task cards
const taskComposer = createComposerController({
  ariaLabel: 'New task description',
  sendTitle: 'Start Task (Enter)',
  actionType: 'create-task',
});

const tabStrip = el('div', 'tab-strip hidden');
tabStrip.setAttribute('role', 'tablist');
tabStrip.setAttribute('aria-label', 'Task views');

const tabButtons = new Map<WorkbenchTab, { button: HTMLButtonElement; badge: HTMLSpanElement }>();
for (let i = 0; i < TABS.length; i++) {
  const spec = TABS[i]!;
  const button = el('button', 'tab');
  button.type = 'button';
  button.id = `tab-${spec.id}`;
  button.setAttribute('role', 'tab');
  button.setAttribute('aria-controls', 'workbench-tabpanel');
  const badge = el('span', 'tab-num', '0');
  button.append(document.createTextNode(spec.label), badge);
  button.addEventListener('click', () => {
    if (activeTab !== spec.id) {
      activeTab = spec.id;
      render();
    }
  });
  button.addEventListener('keydown', (event) => {
    let nextIndex = -1;
    if (event.key === 'ArrowRight') nextIndex = (i + 1) % TABS.length;
    else if (event.key === 'ArrowLeft') nextIndex = (i - 1 + TABS.length) % TABS.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = TABS.length - 1;
    if (nextIndex >= 0) {
      event.preventDefault();
      const targetTab = TABS[nextIndex]!.id;
      activeTab = targetTab;
      render();
      tabButtons.get(targetTab)?.button.focus();
    }
  });
  tabButtons.set(spec.id, { button, badge });
  tabStrip.append(button);
}

const tabPanel = el('div', 'tab-panel hidden');
tabPanel.id = 'workbench-tabpanel';
tabPanel.setAttribute('role', 'tabpanel');

const emptyHint = el('div', 'empty-hint hidden');
const cardsList = el('div', 'cards-list hidden');
const tabList = el('div', 'tab-list hidden');
tabPanel.append(emptyHint, cardsList, tabList);

// Back Face: Plan composer + in-place plan review cards + structured branch plan sheet
const planFace = el('div', 'plan-face hidden');
const planComposer = createComposerController({
  ariaLabel: 'Plan description',
  sendTitle: 'Start Planning (Enter)',
  actionType: 'create-plan-task',
});
planComposer.card.classList.remove('hidden');
const planCardsList = el('div', 'cards-list hidden');
const planBody = el('div');
planFace.append(planComposer.card, planCardsList, planBody);

container.append(bannerError, setupCard, taskComposer.card, tabStrip, tabPanel, planFace);
root.replaceChildren(container);

function hoverButtons(taskId: string): HTMLElement {
  const wrap = el('span', 'card__hover-actions');
  const rename = el('button', 'mini-icon-btn');
  rename.type = 'button';
  rename.title = 'Rename Task';
  rename.setAttribute('aria-label', 'Rename Task');
  rename.append(iconSpan('edit'));
  rename.addEventListener('click', (event) => {
    event.stopPropagation();
    post({ type: 'rename-task', taskId });
  });

  const remove = el('button', 'mini-icon-btn');
  remove.type = 'button';
  remove.title = 'Delete Task';
  remove.setAttribute('aria-label', 'Delete Task');
  remove.append(iconSpan('trash'));
  remove.addEventListener('click', (event) => {
    event.stopPropagation();
    post({ type: 'delete-task', taskId });
  });

  wrap.append(rename, remove);
  return wrap;
}

function scopeKeyFor(taskId: string, runId?: string): string {
  return runId ? `${taskId}:${runId}` : taskId;
}

function pickActiveCandidate(card: WorkbenchTaskCard): WorkbenchCandidateCard {
  const candidates = card.candidates!;
  for (const cand of candidates) {
    const key = `${card.id}:${cand.runId}`;
    if (cand.status === 'rejected') {
      if (!autoClearedRejected.has(key)) {
        autoClearedRejected.add(key);
        if (userSelectedCandidate.get(card.id) === cand.runId) userSelectedCandidate.delete(card.id);
        if (pinnedCandidate.get(card.id) === cand.runId) pinnedCandidate.delete(card.id);
      }
    } else {
      autoClearedRejected.delete(key);
    }
  }
  const explicit = userSelectedCandidate.get(card.id);
  if (explicit) {
    const found = candidates.find((cand) => cand.runId === explicit);
    if (found) return found;
    userSelectedCandidate.delete(card.id);
  }
  const pinned = pinnedCandidate.get(card.id);
  if (pinned) {
    const found = candidates.find((cand) => cand.runId === pinned && cand.status === 'review');
    if (found) return found;
    pinnedCandidate.delete(card.id);
  }
  const chosen = candidates.find((cand) => cand.status === 'review') ?? candidates.find((cand) => cand.status === 'running') ?? candidates[0]!;
  if (chosen.status === 'review') {
    pinnedCandidate.set(card.id, chosen.runId);
  }
  return chosen;
}

function appendReviewActions(containerNode: HTMLElement, taskId: string, runId: string | undefined, acceptLabel: string, rejectHint: string) {
  const actions = el('div', 'card__actions');
  const accept = el('button', 'btn btn--primary');
  accept.type = 'button';
  accept.dataset.action = 'accept';
  accept.append(iconSpan('check'), document.createTextNode(acceptLabel));
  accept.addEventListener('click', () => post({ type: 'accept-edits', taskId, ...(runId ? { runId } : {}) }));

  const reject = el('button', 'btn btn--secondary', 'Reject');
  reject.type = 'button';
  reject.dataset.action = 'reject';
  reject.title = rejectHint;
  reject.addEventListener('click', () => {
    if (runId) {
      if (userSelectedCandidate.get(taskId) === runId) userSelectedCandidate.delete(taskId);
      if (pinnedCandidate.get(taskId) === runId) pinnedCandidate.delete(taskId);
    } else {
      userSelectedCandidate.delete(taskId);
      pinnedCandidate.delete(taskId);
    }
    post({ type: 'reject-edits', taskId, ...(runId ? { runId } : {}) });
  });
  actions.append(accept, reject);
  containerNode.append(actions);
}

function renderFileTreeNodes(parent: HTMLElement, nodes: readonly WorkbenchFileTreeNode[], taskId: string, runId?: string) {
  const scopeKey = scopeKeyFor(taskId, runId);
  for (const node of nodes) {
    if (node.kind === 'folder') {
      const folderKey = `${scopeKey}:${node.folderPath}`;
      const expanded = !collapsedFolders.has(folderKey);
      const group = el('div', 'tree-group');
      const folderBtn = el('button', 'tree-folder');
      folderBtn.type = 'button';
      folderBtn.dataset.folderPath = node.folderPath;
      folderBtn.title = node.folderPath;
      folderBtn.setAttribute('role', 'treeitem');
      folderBtn.setAttribute('aria-expanded', String(expanded));
      folderBtn.append(
        iconSpan(expanded ? 'chevDown' : 'chevRight', 'tree-folder__chev'),
        iconSpan('folder', 'tree-folder__icon'),
        el('span', 'tree-folder__name', node.name),
      );
      if (!expanded) {
        folderBtn.append(el('span', 'tree-folder__count', String(node.fileCount)));
      }
      const toggleFolder = (nextExpanded: boolean) => {
        if (nextExpanded) collapsedFolders.delete(folderKey);
        else collapsedFolders.add(folderKey);
        render();
        container.querySelector<HTMLButtonElement>(`[data-task-id="${CSS.escape(taskId)}"] [data-folder-path="${CSS.escape(node.folderPath)}"]`)?.focus();
      };
      folderBtn.addEventListener('click', () => toggleFolder(!expanded));
      folderBtn.addEventListener('keydown', (event) => {
        if (event.key === 'ArrowLeft' && expanded) {
          event.preventDefault();
          event.stopPropagation();
          toggleFolder(false);
        } else if (event.key === 'ArrowRight' && !expanded) {
          event.preventDefault();
          event.stopPropagation();
          toggleFolder(true);
        }
      });
      group.append(folderBtn);
      if (expanded) {
        const childrenBox = el('div', 'tree-children');
        childrenBox.setAttribute('role', 'group');
        renderFileTreeNodes(childrenBox, node.children, taskId, runId);
        group.append(childrenBox);
      }
      parent.append(group);
    } else {
      const row = el('button', 'file-row');
      row.type = 'button';
      row.dataset.path = node.path;
      row.title = `View diff & comment: ${node.name}`;
      row.setAttribute('role', 'treeitem');
      const badge = el('span', 'ext-badge', extensionBadge(node.path));
      const filePath = el('span', 'file-row__path', node.name);
      const tag = el('span', `file-tag ${node.create ? 'file-tag--new' : 'file-tag--edited'}`, node.create ? 'New' : 'Edited');
      row.append(badge, filePath, tag);
      row.addEventListener('click', () => {
        if (runId) userSelectedCandidate.set(taskId, runId);
        post({ type: 'open-diff', taskId, path: node.path, ...(runId ? { runId } : {}) });
      });
      parent.append(row);
    }
  }
}

function appendFileList(containerNode: HTMLElement, taskId: string, files: readonly { path: string; create: boolean }[], runId?: string) {
  if (files.length === 0) return;
  const filesBox = el('div', 'card__files');
  filesBox.setAttribute('role', 'tree');
  filesBox.setAttribute('aria-label', 'Changed files');
  renderFileTreeNodes(filesBox, buildFileTree(files, currentState.branch), taskId, runId);
  containerNode.append(filesBox);
}

function buildMultiRunCard(card: WorkbenchTaskCard): HTMLElement {
  const article = el('article', `card card--${card.status}`);
  article.dataset.taskId = card.id;
  article.tabIndex = 0;

  const selected = pickActiveCandidate(card);
  const totalCandidates = card.candidates!.length;
  const readyCandidates = card.candidates!.filter((cand) => cand.status === 'review').length;

  const top = el('div', 'card__top');
  // Option A: at most 1 spinner per card (in the card header pill while any candidate is active).
  if (card.canStop) {
    const pill = el('span', card.status === 'review' ? 'review-pill' : 'running-pill');
    pill.append(
      iconSpan('spinner', card.status === 'review' ? 'spin' : 'icon--accent spin'),
      document.createTextNode(`${readyCandidates}/${totalCandidates} ready`),
    );
    top.append(pill);
  } else if (card.status === 'review') {
    const pill = el('span', 'review-pill');
    pill.append(iconSpan('pr'), document.createTextNode(card.statusLabel));
    top.append(pill);
  } else if (card.status === 'running' || card.status === 'stopping') {
    const pill = el('span', 'running-pill');
    pill.append(iconSpan('spinner', 'icon--accent spin'), document.createTextNode(card.statusLabel));
    top.append(pill);
  } else {
    const warningState = card.status === 'no_submission' || card.status === 'failed';
    const left = el('span', 'ended-head__left');
    left.append(iconSpan(warningState ? 'warn' : 'slash', warningState ? 'icon--warn' : ''));
    left.append(el('strong', warningState ? 'ended-status ended-status--warn' : 'ended-status', card.statusLabel));
    top.append(left);
  }

  const metaRight = el('span', 'card__meta-right');
  if (card.canStop) {
    const stopAll = el('button', 'stop-pill');
    stopAll.type = 'button';
    stopAll.title = 'Stop all running candidates';
    stopAll.append(iconSpan('stop'), document.createTextNode('Stop All'));
    stopAll.addEventListener('click', () => post({ type: 'stop-task', taskId: card.id }));
    metaRight.append(stopAll);
  } else if (selected.status === 'review') {
    const countLabel = `${selected.files.length} ${selected.files.length === 1 ? 'file' : 'files'}`;
    metaRight.append(el('span', undefined, countLabel));
  }
  metaRight.append(hoverButtons(card.id));
  top.append(metaRight);

  const title = el('div', card.naming ? 'card__title card__title--naming' : 'card__title', card.naming ? 'Naming task…' : card.title);
  title.title = card.title;
  article.append(top, title);

  const strip = el('div', 'candidate-strip');
  strip.setAttribute('role', 'tablist');
  strip.setAttribute('aria-label', 'Candidate implementations');
  for (const cand of card.candidates!) {
    const isActive = cand.runId === selected.runId;
    const btn = el('button', `cand-tab${isActive ? ' cand-tab--active' : ''}`);
    btn.type = 'button';
    btn.dataset.runId = cand.runId;
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', String(isActive));
    // Option A: static status dots on candidate tabs (ready green, selected running blue, unselected running hollow).
    const dotClass =
      cand.status === 'review'
        ? 'cand-dot cand-dot--ready'
        : cand.status === 'running' || cand.status === 'stopping'
          ? isActive
            ? 'cand-dot cand-dot--active'
            : 'cand-dot cand-dot--waiting'
          : cand.status === 'failed' || cand.status === 'no_submission'
            ? 'cand-dot cand-dot--warn'
            : 'cand-dot cand-dot--muted';
    const dot = el('span', dotClass);
    dot.setAttribute('aria-hidden', 'true');
    const lbl = el('span', 'cand-tab__label', cand.label);
    btn.append(dot, lbl);
    btn.title = `${cand.label} (${cand.agentLabel}) — ${cand.statusLabel}`;
    btn.addEventListener('click', () => {
      userSelectedCandidate.set(card.id, cand.runId);
      render();
    });
    strip.append(btn);
  }
  article.append(strip);

  const slotMetaText = selected.promptNote ? `${selected.agentLabel} · “${selected.promptNote}”` : selected.agentLabel;
  const slotMeta = el('div', 'slot-meta', slotMetaText);
  slotMeta.title = selected.promptNote ? `Agent: ${selected.agentLabel}\nPrompt: ${selected.promptNote}` : `Agent: ${selected.agentLabel}`;
  article.append(slotMeta);

  if (selected.status === 'review') {
    if (selected.summary) article.append(el('div', 'card__summary', selected.summary));
    for (const notice of selected.notices) article.append(el('div', 'card__notice', notice));
    appendFileList(article, card.id, selected.files, selected.runId);
    appendReviewActions(
      article,
      card.id,
      selected.runId,
      `Accept ${selected.label}`,
      `Discard ${selected.label} without applying edits (open a file diff to leave an inline comment if you want changes)`,
    );
  } else if (selected.status === 'running' || selected.status === 'stopping') {
    const runBox = el('div', 'cand-running');
    const left = el('div', 'cand-running__left');
    // Option A: omit the duplicate body spinner; surface live file step and proposed edit count pill instead.
    left.append(el('span', 'cand-running__text', selected.statusLabel));
    if (selected.editCount && selected.editCount > 0) {
      left.append(el('span', 'edit-count-chip', `${selected.editCount} ${selected.editCount === 1 ? 'edit' : 'edits'}`));
    }
    const stopOne = el('button', 'stop-pill');
    stopOne.type = 'button';
    stopOne.disabled = !selected.canStop;
    stopOne.title = `Stop ${selected.label}`;
    stopOne.append(iconSpan('stop'), document.createTextNode(selected.canStop ? 'Stop' : 'Stopping'));
    stopOne.addEventListener('click', () => post({ type: 'stop-task', taskId: card.id, runId: selected.runId }));
    runBox.append(left, stopOne);
    article.append(runBox);
    for (const notice of selected.notices) article.append(el('div', 'card__notice', notice));
  } else {
    const warningState = selected.status === 'no_submission' || selected.status === 'failed';
    const body = el('div', 'card__summary');
    body.append(el('strong', warningState ? 'ended-status ended-status--warn' : 'ended-status', selected.statusLabel));
    if (selected.summary && selected.summary !== selected.statusLabel) {
      body.append(document.createTextNode(` — ${selected.summary}`));
    }
    article.append(body);
  }

  return article;
}

function buildReviewCard(card: WorkbenchTaskCard): HTMLElement {
  const article = el('article', 'card card--review');
  article.dataset.taskId = card.id;
  article.tabIndex = 0;

  const top = el('div', 'card__top');
  const pill = el('span', 'review-pill');
  pill.append(iconSpan('pr'), document.createTextNode(card.statusLabel));
  const metaRight = el('span', 'card__meta-right');
  const countLabel = `${card.files.length} ${card.files.length === 1 ? 'file' : 'files'}`;
  metaRight.append(el('span', undefined, countLabel), hoverButtons(card.id));
  top.append(pill, metaRight);

  const title = el('div', 'card__title', card.title);
  article.append(top, title);
  if (card.summary) article.append(el('div', 'card__summary', card.summary));
  for (const notice of card.notices) article.append(el('div', 'card__notice', notice));

  appendFileList(article, card.id, card.files);
  appendReviewActions(
    article,
    card.id,
    undefined,
    'Accept',
    'Discard this result without applying edits (open a file diff to leave an inline comment if you want changes)',
  );

  return article;
}

function buildRunningCard(card: WorkbenchTaskCard): HTMLElement {
  const article = el('article', `card card--${card.status}`);
  article.dataset.taskId = card.id;
  article.tabIndex = 0;

  const row = el('div', 'running-row');
  row.append(iconSpan('spinner', 'icon--accent spin'));

  const body = el('div', 'running-row__body');
  const title = el('div', card.naming ? 'running-row__title running-row__title--naming' : 'running-row__title', card.naming ? 'Naming task…' : card.title);
  title.title = card.title;
  const sub = el('div', 'running-row__sub');
  const subText = card.naming ? `“${card.title}”` : `${card.channelLabel} · ${card.statusLabel}`;
  sub.append(el('span', 'running-row__sub-text', subText));
  if (card.editCount && card.editCount > 0) {
    sub.append(el('span', 'edit-count-chip', `${card.editCount} ${card.editCount === 1 ? 'edit' : 'edits'}`));
  }
  body.append(title, sub);
  row.append(body);

  const stop = el('button', 'stop-pill');
  stop.type = 'button';
  stop.disabled = !card.canStop;
  stop.append(iconSpan('stop'), document.createTextNode(card.canStop ? 'Stop' : 'Stopping'));
  stop.addEventListener('click', () => post({ type: 'stop-task', taskId: card.id }));
  row.append(stop);

  article.append(row);
  for (const notice of card.notices) article.append(el('div', 'card__notice', notice));
  return article;
}

function buildEndedCard(card: WorkbenchTaskCard): HTMLElement {
  const article = el('article', `card card--${card.status}`);
  article.dataset.taskId = card.id;
  article.tabIndex = 0;

  const head = el('div', 'ended-head');
  const left = el('span', 'ended-head__left');
  const warningState = card.status === 'no_submission' || card.status === 'failed';
  left.append(iconSpan(warningState ? 'warn' : 'slash', warningState ? 'icon--warn' : ''));
  const title = el('span', 'ended-head__title', card.title);
  title.title = card.title;
  left.append(title);

  const right = el('span', 'card__meta-right');
  const rename = el('button', 'mini-icon-btn');
  rename.type = 'button';
  rename.title = 'Rename Task';
  rename.setAttribute('aria-label', 'Rename Task');
  rename.append(iconSpan('edit'));
  rename.addEventListener('click', () => post({ type: 'rename-task', taskId: card.id }));

  const remove = el('button', 'pill-btn');
  remove.type = 'button';
  remove.append(iconSpan('trash'), document.createTextNode('Delete'));
  remove.addEventListener('click', () => post({ type: 'delete-task', taskId: card.id }));
  right.append(rename, remove);

  head.append(left, right);
  article.append(head);
  const body = el('div', 'card__summary');
  body.append(el('strong', warningState ? 'ended-status ended-status--warn' : 'ended-status', card.statusLabel));
  if (card.summary && card.summary !== card.statusLabel) {
    body.append(document.createTextNode(` — ${selectedSummaryText(card)}`));
  }
  article.append(body);
  return article;
}

function selectedSummaryText(card: WorkbenchTaskCard): string {
  return card.summary ?? '';
}

function buildCard(card: WorkbenchTaskCard): HTMLElement {
  const node = card.candidates?.length
    ? buildMultiRunCard(card)
    : card.status === 'review'
      ? buildReviewCard(card)
      : card.status === 'running' || card.status === 'stopping'
        ? buildRunningCard(card)
        : buildEndedCard(card);
  node.addEventListener('pointerenter', () => {
    hoveredTaskId = card.id;
  });
  node.addEventListener('pointerleave', () => {
    if (hoveredTaskId === card.id) hoveredTaskId = undefined;
  });
  node.addEventListener('keydown', (event) => {
    if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      post({ type: 'move-task', taskId: card.id, offset: event.key === 'ArrowUp' ? -1 : 1 });
    }
  });
  return node;
}

function captureCardFocusDescriptor(listRoot: HTMLElement): { taskId: string; selector?: string } | undefined {
  if (!document.hasFocus()) return undefined;
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !listRoot.contains(active)) return undefined;
  const cardEl = active.closest<HTMLElement>('[data-task-id]');
  const taskId = cardEl?.dataset.taskId;
  if (!taskId) return undefined;
  if (active === cardEl) return { taskId };
  if (active.dataset.path) return { taskId, selector: `[data-path="${CSS.escape(active.dataset.path)}"]` };
  if (active.dataset.folderPath) return { taskId, selector: `[data-folder-path="${CSS.escape(active.dataset.folderPath)}"]` };
  if (active.dataset.runId) return { taskId, selector: `[data-run-id="${CSS.escape(active.dataset.runId)}"]` };
  if (active.dataset.action) return { taskId, selector: `[data-action="${CSS.escape(active.dataset.action)}"]` };
  return { taskId };
}

function buildBranchGroup(group: WorkbenchBranchGroup): HTMLElement {
  const wrap = el('section', 'card branch-card');
  const expanded = !collapsedBranches.has(group.branch);
  const toggle = el('button', 'branch-toggle');
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', String(expanded));
  toggle.append(
    iconSpan(expanded ? 'chevDown' : 'chevRight'),
    iconSpan('branch'),
    el('span', 'branch-toggle__name', group.branch),
    el('span', 'branch-count', String(group.tasks.length)),
  );
  toggle.addEventListener('click', () => {
    if (expanded) collapsedBranches.add(group.branch);
    else collapsedBranches.delete(group.branch);
    render();
  });
  wrap.append(toggle);

  if (expanded) {
    const list = el('div', 'branch-tasks');
    for (const task of group.tasks) {
      const row = el('div', 'branch-task-row');
      const title = el('span', 'branch-task-row__title', task.title);
      title.title = task.title;
      const status = el('span', 'branch-task-row__status', task.statusLabel);
      row.append(title, status);

      if (task.canStop) {
        const stop = el('button', 'stop-pill');
        stop.type = 'button';
        stop.append(iconSpan('stop'), document.createTextNode('Stop'));
        stop.addEventListener('click', () => post({ type: 'stop-task', taskId: task.id }));
        row.append(stop);
      } else {
        const move = el('button', 'pill-btn', 'Move here');
        move.type = 'button';
        move.title = 'Move Task to Current Branch';
        move.addEventListener('click', () => post({ type: 'move-task-to-branch', taskId: task.id }));
        row.append(move);
      }

      const remove = el('button', 'mini-icon-btn');
      remove.type = 'button';
      remove.title = 'Delete Task';
      remove.setAttribute('aria-label', 'Delete Task');
      remove.append(iconSpan('trash'));
      remove.addEventListener('click', () => post({ type: 'delete-task', taskId: task.id }));
      row.append(remove);

      list.append(row);
    }
    wrap.append(list);
  }
  return wrap;
}

function openStepReviewDiff(taskId: string) {
  const card = currentState.cards.find((item) => item.id === taskId);
  if (!card) return;
  if (card.candidates?.length) {
    const active = pickActiveCandidate(card);
    const targetFile = active.files.find((f) => f.path !== 'warden:plan.md') ?? active.files[0];
    if (targetFile) {
      post({ type: 'open-diff', taskId: card.id, path: targetFile.path, runId: active.runId });
    }
    return;
  }
  const targetFile = card.files.find((f) => f.path !== 'warden:plan.md') ?? card.files[0];
  if (targetFile) {
    post({ type: 'open-diff', taskId: card.id, path: targetFile.path });
  }
}

function buildPlanSheet(plan: WorkbenchPlanView): HTMLElement {
  const sheet = el('section', 'plan-sheet');
  const head = el('div', 'plan-head');
  const headTop = el('div', 'plan-head__top');
  const title = el('div', 'plan-title', plan.title);

  const iconActions = el('div', 'plan-icon-actions');
  const editBtn = el('button', 'mini-icon-btn');
  editBtn.type = 'button';
  editBtn.title = 'Open Plan in Editor';
  editBtn.setAttribute('aria-label', 'Open Plan in Editor');
  editBtn.append(iconSpan('edit'));
  editBtn.addEventListener('click', () => post({ type: 'open-plan-editor' }));

  const clearBtn = el('button', 'mini-icon-btn');
  clearBtn.type = 'button';
  clearBtn.title = 'Clear Plan';
  clearBtn.setAttribute('aria-label', 'Clear Plan');
  clearBtn.append(iconSpan('trash'));
  clearBtn.addEventListener('click', () => post({ type: 'clear-plan' }));

  iconActions.append(editBtn, clearBtn);
  headTop.append(title, iconActions);
  head.append(headTop);

  if (plan.summary) {
    head.append(el('div', 'plan-summary', plan.summary));
  }

  if (plan.totalSteps > 0) {
    const progress = el('div', 'plan-progress');
    const track = el('div', 'plan-progress__track');
    const fill = el('div', 'plan-progress__fill');
    const pct = Math.max(0, Math.min(100, Math.round((plan.completedSteps / plan.totalSteps) * 100)));
    fill.style.width = `${pct}%`;
    track.append(fill);
    progress.append(track, el('span', 'plan-progress__count', `${plan.completedSteps}/${plan.totalSteps} complete`));
    head.append(progress);
  }

  sheet.append(head);

  for (const section of plan.sections) {
    if (section.heading) {
      sheet.append(el('div', 'plan-group-band', section.heading));
    }
    if (section.notes) {
      sheet.append(el('div', 'plan-section-notes', section.notes));
    }
    for (const step of section.steps) {
      const row = el('div', `plan-row${step.status === 'done' ? ' plan-row--done' : ''}`);
      const glyph = el('span', 'plan-row__glyph');
      if (step.status === 'done') {
        glyph.append(iconSpan('passFilled', 'icon--passed'));
      } else if (step.status === 'review') {
        glyph.append(iconSpan('stepReview', 'icon--accent'));
      } else if (step.status === 'running') {
        glyph.append(iconSpan('spinner', 'icon--accent spin'));
      } else {
        glyph.append(iconSpan('stepTodo'));
      }

      const textSpan = el('span', 'plan-row__text');
      appendInlineCodeText(textSpan, step.text);
      row.append(glyph, textSpan);

      if (step.status === 'todo') {
        const startBtn = el('button', 'plan-start-btn', 'Start');
        startBtn.type = 'button';
        startBtn.title = 'Start this step in the background';
        startBtn.addEventListener('click', () => post({ type: 'start-plan-step', line: step.line, stepText: step.text }));
        row.append(startBtn);
      } else if (step.status === 'review') {
        if (step.taskId) {
          const reviewBtn = el('button', 'plan-row__status plan-row__status--review', 'Review');
          reviewBtn.type = 'button';
          reviewBtn.title = 'Open review diff';
          const linkedTaskId = step.taskId;
          reviewBtn.addEventListener('click', () => openStepReviewDiff(linkedTaskId));
          row.append(reviewBtn);
        } else {
          row.append(el('span', 'plan-row__status plan-row__status--review', 'Review'));
        }
      } else if (step.status === 'running') {
        row.append(el('span', 'plan-row__status', 'Running'));
      }

      sheet.append(row);
    }
  }

  return sheet;
}

function buildBarePlanEmpty(branch: string | null): HTMLElement {
  const empty = el('div', 'bare-empty');
  empty.append(el('span', 'bare-empty__label', branch ? `No plan on ${branch}.` : 'No plan yet.'));
  const openLink = el('button', 'bare-empty__link', '+ Open in editor');
  openLink.type = 'button';
  openLink.addEventListener('click', () => post({ type: 'open-plan-editor' }));
  empty.append(openLink);
  return empty;
}

function renderCardsWithScrollAnchor(listEl: HTMLElement, visibleCards: readonly WorkbenchTaskCard[]) {
  const focusBefore = captureCardFocusDescriptor(listEl);
  const anchorTaskId = focusBefore?.taskId ?? hoveredTaskId;
  const anchorBefore = anchorTaskId ? listEl.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(anchorTaskId)}"]`) : null;
  const anchorBeforeTop = anchorBefore ? anchorBefore.getBoundingClientRect().top : undefined;
  const prevScrollY = window.scrollY;

  listEl.classList.toggle('hidden', visibleCards.length === 0);
  listEl.replaceChildren(...visibleCards.map((card) => buildCard(card)));

  // Keep the card under review visually anchored when an earlier background task finishes and expands.
  if (prevScrollY > 0 && anchorTaskId && anchorBeforeTop !== undefined) {
    const anchorAfter = listEl.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(anchorTaskId)}"]`);
    if (anchorAfter) {
      const delta = anchorAfter.getBoundingClientRect().top - anchorBeforeTop;
      if (Math.abs(delta) > 0.5) window.scrollBy(0, delta);
    } else {
      window.scrollTo(0, prevScrollY);
    }
  } else if (prevScrollY > 0) {
    window.scrollTo(0, prevScrollY);
  }

  // Restore focus inside the reviewed card ONLY when this webview already owns focus; never steal focus from the editor.
  if (focusBefore && document.hasFocus()) {
    const targetCard = listEl.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(focusBefore.taskId)}"]`);
    const targetNode = focusBefore.selector ? (targetCard?.querySelector<HTMLElement>(focusBefore.selector) ?? targetCard) : targetCard;
    targetNode?.focus({ preventScroll: true });
  }
}

function render() {
  const state = currentState;

  if (state.bannerError) {
    bannerError.textContent = state.bannerError;
    bannerError.classList.remove('hidden');
  } else {
    bannerError.classList.add('hidden');
  }

  setupCard.classList.toggle('hidden', state.mode !== 'setup');

  const ready = state.mode === 'ready';
  const isPlanFace = ready && state.face === 'plan';

  taskComposer.card.classList.toggle('hidden', !ready || isPlanFace);
  tabStrip.classList.toggle('hidden', !ready || isPlanFace);
  tabPanel.classList.toggle('hidden', !ready || isPlanFace);
  planFace.classList.toggle('hidden', !isPlanFace);

  if (!ready) {
    return;
  }

  const configuredCount = state.multiRunCount ?? 0;
  const multiOn = Boolean(state.multiRunEnabled && configuredCount > 0);
  taskComposer.input.placeholder = state.branch ? `New task on ${state.branch}…` : 'New task…';
  taskComposer.syncMultiRun(multiOn, configuredCount);
  planComposer.input.placeholder = state.branch ? `Plan on ${state.branch}…` : 'Plan…';
  planComposer.syncMultiRun(multiOn, configuredCount);

  if (isPlanFace) {
    planComposer.syncLayout();
    const visiblePlanCards = state.planCards ?? [];
    renderCardsWithScrollAnchor(planCardsList, visiblePlanCards);
    if (state.plan) {
      planBody.replaceChildren(buildPlanSheet(state.plan));
    } else if (visiblePlanCards.length === 0) {
      planBody.replaceChildren(buildBarePlanEmpty(state.branch));
    } else {
      planBody.replaceChildren();
    }
    return;
  }

  taskComposer.syncLayout();

  const counts = computeWorkbenchTabCounts(state);
  for (const spec of TABS) {
    const entry = tabButtons.get(spec.id);
    if (!entry) continue;
    const selected = activeTab === spec.id;
    entry.button.classList.toggle('tab--active', selected);
    entry.button.setAttribute('aria-selected', String(selected));
    entry.button.tabIndex = selected ? 0 : -1;
    const count = counts[spec.id];
    entry.badge.textContent = String(count);
    entry.badge.classList.toggle('tab-num--accent', spec.id === 'review' && count > 0);
  }
  tabPanel.setAttribute('aria-labelledby', `tab-${activeTab}`);

  const spec = TABS.find((item) => item.id === activeTab)!;

  if (activeTab === 'active' || activeTab === 'review') {
    const visibleCards = cardsForTab(state, activeTab);
    tabList.classList.add('hidden');
    tabList.replaceChildren();
    emptyHint.textContent = spec.emptyText;
    emptyHint.classList.toggle('hidden', visibleCards.length > 0);
    renderCardsWithScrollAnchor(cardsList, visibleCards);
    return;
  }

  cardsList.classList.add('hidden');
  cardsList.replaceChildren();

  if (activeTab === 'applied') {
    emptyHint.textContent = spec.emptyText;
    emptyHint.classList.toggle('hidden', state.applied.length > 0);
    tabList.classList.toggle('hidden', state.applied.length === 0);
    tabList.replaceChildren(
      ...state.applied.map((item) => {
        const row = el('div', 'card applied-card');
        const line = el('div', 'applied-row');
        const title = el('span', 'applied-row__title', item.title);
        title.title = item.title;
        line.append(iconSpan('passFilled', 'icon--passed'), title, el('span', 'applied-row__tag', 'Applied'), hoverButtons(item.id));
        row.append(line);
        return row;
      }),
    );
    return;
  }

  emptyHint.textContent = spec.emptyText;
  emptyHint.classList.toggle('hidden', state.branches.length > 0);
  tabList.classList.toggle('hidden', state.branches.length === 0);
  tabList.replaceChildren(...state.branches.map((group) => buildBranchGroup(group)));
}

window.addEventListener('message', (event: MessageEvent<WorkbenchHostMessage>) => {
  const message = event.data;
  if (!message || typeof message !== 'object') return;
  if (message.type === 'state') {
    currentState = message.state;
    taskComposer.history.syncEntries(message.state.inputHistory);
    planComposer.history.syncEntries(message.state.planInputHistory);
    render();
  } else if (message.type === 'task-created') {
    if (message.requestId === taskComposer.pendingRequestId) {
      taskComposer.completeCreated();
      if (activeTab !== 'active') {
        activeTab = 'active';
        render();
      }
    } else if (message.requestId === planComposer.pendingRequestId) {
      planComposer.completeCreated();
    }
  } else if (message.type === 'task-create-failed') {
    if (message.requestId === taskComposer.pendingRequestId) {
      taskComposer.completeFailed();
    } else if (message.requestId === planComposer.pendingRequestId) {
      planComposer.completeFailed();
    }
  } else if (message.type === 'focus-composer') {
    if (currentState.face === 'plan') planComposer.input.focus();
    else taskComposer.input.focus();
  } else if (message.type === 'prefill-composer') {
    taskComposer.history.setDraft(message.prompt);
    taskComposer.input.value = message.prompt;
    if (activeTab !== 'active') {
      activeTab = 'active';
      render();
    }
    taskComposer.syncLayout();
    taskComposer.input.focus();
    taskComposer.input.setSelectionRange(taskComposer.input.value.length, taskComposer.input.value.length);
    taskComposer.input.scrollTop = taskComposer.input.scrollHeight;
  }
});

render();
post({ type: 'ready' });
