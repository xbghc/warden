import type { WorkbenchBranchGroup, WorkbenchClientMessage, WorkbenchHostMessage, WorkbenchTaskCard, WorkbenchViewModel } from './protocol.js';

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
  stop: `<svg viewBox="0 0 16 16" width="11" height="11" fill="currentColor"><rect x="3.5" y="3.5" width="9" height="9" rx="1.5"/></svg>`,
  warn: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M8 2.2 14.3 13.5H1.7L8 2.2Z" stroke-linejoin="round"/><path d="M8 6.3v3.5" stroke-linecap="round"/><circle cx="8" cy="11.7" r="0.7" fill="currentColor" stroke="none"/></svg>`,
  slash: `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="8" cy="8" r="5.8"/><path d="m4.2 11.8 7.6-7.6"/></svg>`,
  branch: `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.4"><circle cx="4.5" cy="3.5" r="1.6"/><circle cx="4.5" cy="12.5" r="1.6"/><circle cx="11.5" cy="5.5" r="1.6"/><path d="M4.5 5.1v5.8M11.5 7.1c0 2.5-7 1.5-7 3.8"/></svg>`,
  chevDown: `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5"><path d="m4 6 4 4 4-4"/></svg>`,
  chevRight: `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5"><path d="m6 4 4 4-4 4"/></svg>`,
  trash: `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M3 4.5h10M6 4.5V3a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.5M4.5 4.5l.6 8.5a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-8.5"/></svg>`,
  edit: `<svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.3"><path d="M11.5 2.5a1.4 1.4 0 0 1 2 2L5.5 12.5 2.5 13.5l1-3z"/></svg>`,
} as const;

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

let currentState: WorkbenchViewModel = { mode: 'loading', branch: null, cards: [], applied: [], branches: [] };
let pendingCreateId: string | undefined;
let openRejectTaskId: string | undefined;
const rejectDrafts = new Map<string, string>();
const expandedBranches = new Set<string>();
let nextRequest = 0;

// Persistent root elements so typing in the composer is never interrupted by background card updates.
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

// Ready view: persistent composer + dynamic cards + dynamic footer
const composerCard = el('div', 'composer-card hidden');
const composerInput = el('textarea', 'composer-input');
composerInput.rows = 1;
composerInput.setAttribute('aria-label', 'New task description');
const composerSend = el('button', 'composer-send');
composerSend.type = 'button';
composerSend.title = 'Start Task (Enter)';
composerSend.setAttribute('aria-label', 'Start Task');
composerSend.append(iconSpan('send'));
composerCard.append(composerInput, composerSend);

const emptyHint = el('div', 'empty-hint hidden', 'Enter a change above to start immediately, or click Implement with Warden above any TODO or FIXME comment.');
const cardsList = el('div', 'cards-list hidden');
const footerSection = el('div', 'footer-section hidden');

container.append(bannerError, setupCard, composerCard, emptyHint, cardsList, footerSection);
root.replaceChildren(container);

function syncComposerControls() {
  composerInput.disabled = !!pendingCreateId;
  composerSend.disabled = !!pendingCreateId || !composerInput.value.trim();
}

function resizeComposer() {
  composerInput.style.height = 'auto';
  composerInput.style.height = `${Math.min(composerInput.scrollHeight, 116)}px`;
  syncComposerControls();
}

function submitComposer() {
  const prompt = composerInput.value.trim();
  if (!prompt || pendingCreateId) return;
  const requestId = `req-${++nextRequest}`;
  pendingCreateId = requestId;
  syncComposerControls();
  post({ type: 'create-task', requestId, prompt });
}

composerInput.addEventListener('input', resizeComposer);
composerInput.addEventListener('keydown', (event) => {
  if (event.isComposing) return;
  if (event.key === 'Enter' && (!event.shiftKey || event.metaKey || event.ctrlKey)) {
    event.preventDefault();
    submitComposer();
  }
});
composerSend.addEventListener('click', submitComposer);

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

function buildReviewCard(card: WorkbenchTaskCard, preservedRejectInput?: HTMLTextAreaElement): HTMLElement {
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

  if (card.files.length > 0) {
    const filesBox = el('div', 'card__files');
    for (const file of card.files) {
      const row = el('button', 'file-row');
      row.type = 'button';
      row.title = `View diff: ${file.path}`;
      const badge = el('span', 'ext-badge', extensionBadge(file.path));
      const filePath = el('span', 'file-row__path', file.path);
      const tag = el('span', `file-tag ${file.create ? 'file-tag--new' : 'file-tag--edited'}`, file.create ? 'New' : 'Edited');
      row.append(badge, filePath, tag);
      row.addEventListener('click', () => post({ type: 'open-diff', taskId: card.id, path: file.path }));
      filesBox.append(row);
    }
    article.append(filesBox);
  }

  if (openRejectTaskId === card.id) {
    const box = el('div', 'reject-box');
    const input = preservedRejectInput ?? el('textarea', 'reject-input');
    if (!preservedRejectInput) {
      input.placeholder = 'Tell the agent what to change…';
      input.value = rejectDrafts.get(card.id) ?? '';
      input.addEventListener('input', () => rejectDrafts.set(card.id, input.value));
      input.addEventListener('keydown', (event) => {
        if (event.isComposing) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          openRejectTaskId = undefined;
          render();
        } else if (event.key === 'Enter' && (!event.shiftKey || event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          const comment = input.value.trim();
          openRejectTaskId = undefined;
          rejectDrafts.delete(card.id);
          post({ type: 'reject-edits', taskId: card.id, comment });
          render();
        }
      });
    }
    const footer = el('div', 'reject-box__footer');
    const cancel = el('button', 'btn btn--secondary', 'Cancel');
    cancel.type = 'button';
    cancel.addEventListener('click', () => {
      openRejectTaskId = undefined;
      render();
    });
    const send = el('button', 'btn btn--primary', 'Send Feedback');
    send.type = 'button';
    send.addEventListener('click', () => {
      const comment = input.value.trim();
      openRejectTaskId = undefined;
      rejectDrafts.delete(card.id);
      post({ type: 'reject-edits', taskId: card.id, comment });
      render();
    });
    footer.append(cancel, send);
    box.append(input, footer);
    article.append(box);
  } else {
    const actions = el('div', 'card__actions');
    const accept = el('button', 'btn btn--primary');
    accept.type = 'button';
    accept.append(iconSpan('check'), document.createTextNode('Accept'));
    accept.addEventListener('click', () => post({ type: 'accept-edits', taskId: card.id }));

    const reject = el('button', 'btn btn--secondary', 'Reject…');
    reject.type = 'button';
    reject.addEventListener('click', () => {
      openRejectTaskId = card.id;
      render();
      cardsList.querySelector<HTMLTextAreaElement>(`[data-task-id="${CSS.escape(card.id)}"] .reject-input`)?.focus();
    });
    actions.append(accept, reject);
    article.append(actions);
  }

  return article;
}

function buildRunningCard(card: WorkbenchTaskCard): HTMLElement {
  const article = el('article', `card card--${card.status}`);
  article.dataset.taskId = card.id;
  article.tabIndex = 0;

  const row = el('div', 'running-row');
  row.append(iconSpan('spinner', 'icon--accent spin'));

  const body = el('div', 'running-row__body');
  const title = el('div', 'running-row__title', card.title);
  title.title = card.title;
  const sub = el('div', 'running-row__sub', `${card.channelLabel} · ${card.statusLabel}`);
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
    body.append(document.createTextNode(` — ${card.summary}`));
  }
  article.append(body);
  return article;
}

function buildCard(card: WorkbenchTaskCard, preservedRejectInput?: HTMLTextAreaElement): HTMLElement {
  const node =
    card.status === 'review'
      ? buildReviewCard(card, preservedRejectInput)
      : card.status === 'running' || card.status === 'stopping'
        ? buildRunningCard(card)
        : buildEndedCard(card);
  node.addEventListener('keydown', (event) => {
    if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      post({ type: 'move-task', taskId: card.id, offset: event.key === 'ArrowUp' ? -1 : 1 });
    }
  });
  return node;
}

function buildBranchGroup(group: WorkbenchBranchGroup): HTMLElement {
  const wrap = el('div', 'branch-group');
  const expanded = expandedBranches.has(group.branch);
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
    if (expanded) expandedBranches.delete(group.branch);
    else expandedBranches.add(group.branch);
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
  composerCard.classList.toggle('hidden', !ready);
  if (!ready) {
    emptyHint.classList.add('hidden');
    cardsList.classList.add('hidden');
    footerSection.classList.add('hidden');
    return;
  }

  composerInput.placeholder = state.branch ? `New task on ${state.branch}…` : 'New task…';
  syncComposerControls();

  // If the task whose inline reject box was open is no longer waiting for review, close it.
  if (openRejectTaskId && !state.cards.some((card) => card.id === openRejectTaskId && card.status === 'review')) {
    openRejectTaskId = undefined;
  }

  // Preserve an active inline reject textarea across background updates so typing is never interrupted.
  const activeReject =
    openRejectTaskId && document.activeElement instanceof HTMLTextAreaElement && document.activeElement.classList.contains('reject-input')
      ? {
          taskId: openRejectTaskId,
          element: document.activeElement,
          start: document.activeElement.selectionStart,
          end: document.activeElement.selectionEnd,
        }
      : undefined;

  const hasAnyItems = state.cards.length > 0 || state.applied.length > 0 || state.branches.length > 0;
  emptyHint.classList.toggle('hidden', hasAnyItems);

  cardsList.classList.toggle('hidden', state.cards.length === 0);
  cardsList.replaceChildren(...state.cards.map((card) => buildCard(card, activeReject?.taskId === card.id ? activeReject.element : undefined)));

  if (activeReject) {
    activeReject.element.focus();
    activeReject.element.setSelectionRange(activeReject.start, activeReject.end);
  }

  const hasFooter = state.applied.length > 0 || state.branches.length > 0;
  footerSection.classList.toggle('hidden', !hasFooter);
  if (hasFooter) {
    const footerNodes: HTMLElement[] = [];
    for (const item of state.applied) {
      const row = el('div', 'applied-row');
      const title = el('span', 'applied-row__title', item.title);
      title.title = item.title;
      row.append(iconSpan('passFilled', 'icon--passed'), title, el('span', 'applied-row__tag', 'Applied'), hoverButtons(item.id));
      footerNodes.push(row);
    }
    for (const group of state.branches) {
      footerNodes.push(buildBranchGroup(group));
    }
    footerSection.replaceChildren(...footerNodes);
  }
}

window.addEventListener('message', (event: MessageEvent<WorkbenchHostMessage>) => {
  const message = event.data;
  if (!message || typeof message !== 'object') return;
  if (message.type === 'state') {
    currentState = message.state;
    render();
  } else if (message.type === 'task-created' && message.requestId === pendingCreateId) {
    pendingCreateId = undefined;
    composerInput.value = '';
    resizeComposer();
  } else if (message.type === 'task-create-failed' && message.requestId === pendingCreateId) {
    pendingCreateId = undefined;
    syncComposerControls();
  } else if (message.type === 'focus-composer') {
    composerInput.focus();
  }
});

render();
post({ type: 'ready' });
