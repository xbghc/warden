const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');

const eventually = async (condition, description, timeout = 30_000) => {
  const deadline = Date.now() + timeout;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

/** The whole loop in the packaged extension: Structured Review Cards webview, immediate execution, native diff review, decision, apply, stop and branches. */
exports.run = async () => {
  const fixture = JSON.parse(await fs.readFile(process.env.WARDEN_VSCODE_FIXTURE, 'utf8'));
  const extension = vscode.extensions.getExtension('xbghc.warden');
  assert(extension, 'extension is installed');
  const viewTitleCommands = (extension.packageJSON.contributes?.menus?.['view/title'] ?? []).map((entry) => entry.command);
  assert(!viewTitleCommands.includes('warden.createTask'), 'the sidebar view title omits the redundant + New Task button');
  assert(viewTitleCommands.includes('warden.showPlanView'), 'the sidebar view title contributes Switch to Plan View');
  assert(viewTitleCommands.includes('warden.showTasksView'), 'the sidebar view title contributes Switch to Tasks View');
  const workbench = await extension.activate();
  const readme = path.join(fixture.root, 'README.md');
  const added = path.join(fixture.root, 'notes', 'new.txt');
  const read = (file) => fs.readFile(file, 'utf8');
  const exists = (file) =>
    fs.stat(file).then(
      () => true,
      () => false,
    );
  const journal = () => read(fixture.journal).then((text) => text.trim().split('\n').map(JSON.parse));
  const submits = () =>
    read(`${fixture.journal}.submits`)
      .then((text) => text.trim().split('\n').filter(Boolean).map(JSON.parse))
      .catch(() => []);
  const model = () => workbench.sidebar.latestModel();
  const tabCounts = async () => {
    const state = await model();
    return {
      active: state.cards.length,
      review: state.cards.filter((card) => card.status === 'review').length,
      applied: state.applied.length,
      branches: state.branches.reduce((sum, group) => sum + group.tasks.length, 0),
    };
  };
  const sendViewAction = (action) => workbench.sidebar.receive(action);

  console.log('Checking that the workbench resolves its Structured Review Cards webview and waits for an agent');
  const root = workbench.store.folder;
  assert.equal(root.toLowerCase(), fixture.root.toLowerCase());
  assert.equal(workbench.state().ready, false, 'without a configured agent the workbench is not available');
  await vscode.commands.executeCommand('warden.task.focus');
  await eventually(() => !!workbench.sidebar.resolvedView, 'the workbench WebviewView to resolve');
  assert.match(workbench.sidebar.resolvedView.webview.html, /default-src 'none'/, 'webview enforces a strict CSP');
  assert.equal((await model()).mode, 'setup', 'unconfigured ACP shows the setup card');

  const agentRows = () => workbench.agentRows().map((row) => [row.action, row.description]);
  assert.deepEqual(agentRows(), [
    ['profiles', 'Not Configured'],
    ['example', undefined],
    ['channel', 'ACP'],
    ['output', undefined],
  ]);
  const alerts = [];
  workbench.notify = async (message, ...actions) => {
    alerts.push([message, actions]);
    return undefined;
  };

  console.log('Checking that a failed connection is announced once');
  const configure = (agents) => vscode.workspace.getConfiguration('warden').update('acpAgents', agents, vscode.ConfigurationTarget.Global);
  await configure({ broken: { label: 'Broken agent', command: fixture.node, args: [path.join(fixture.root, 'missing-agent.mjs')] } });
  await eventually(() => alerts.length, 'the connection failure notification');
  assert.equal(workbench.state().agentReadiness.status, 'error');
  assert.match(alerts[0][0], /^Warden: /);
  assert.deepEqual(alerts[0][1], ['Connect ACP', 'Show Output'], 'the notification offers the retry itself');
  assert.equal(workbench.state().ready, false);
  assert.deepEqual(agentRows()[0], ['connect', 'Broken agent · Connection Failed']);
  workbench.render();
  assert.deepEqual(alerts.map((row) => row[0]).slice(1), []);

  console.log('Checking the ACP connection');
  await configure({ fixture: { label: 'Test agent', command: fixture.node, args: [fixture.agent, fixture.journal, 'workbench'] } });
  await eventually(() => workbench.state().ready, 'the workbench ACP connection');
  assert.equal((await model()).mode, 'ready');
  assert.deepEqual(agentRows().slice(0, 2), [
    ['connect', 'Test agent · Connected'],
    ['disconnect', undefined],
  ]);
  assert.equal(alerts.length, 1, 'a successful connection is silent');

  console.log('Checking that creating a task from the inline composer card starts execution immediately and reaches a Review Card');
  await sendViewAction({ type: 'create-task', requestId: 'req-1', prompt: '  Rename the greeting  ' });
  assert.deepEqual(
    workbench.tasks.map((task) => [task.title, task.status, task.agent]),
    [['Rename the greeting', 'open', { kind: 'acp' }]],
  );
  const task = workbench.tasks[0];
  await eventually(() => workbench.state().reviewing.includes(task.id), 'the immediate agent submission');
  const created = (await journal()).find((row) => row.method === 'session/new' && row.params.mcpServers?.length);
  assert(created, 'the task agent received a session with the edit tools');
  assert.equal(created.params.cwd.toLowerCase(), root.toLowerCase(), 'the agent works in the user folder; no copy is made');
  assert.equal(created.params.mcpServers.length, 1, 'the edit tools reach an ACP agent as one MCP server');
  await eventually(
    () => agentRows().find(([action]) => action === 'processes')?.[1] === '1 running',
    'the stateless task agent process to close immediately once submit persists the review',
  );

  console.log('Checking Review Card contents, native diffs and inline rejection');
  assert.equal(await read(readme), 'Baseline\n', 'a submission changes nothing until accepted');
  const reviewCard = (await model()).cards[0];
  assert.equal(reviewCard.status, 'review');
  assert.equal(reviewCard.statusLabel, 'Ready for Review');
  assert.equal(reviewCard.summary, 'Change the greeting');
  assert.deepEqual(reviewCard.files, [
    { path: 'README.md', create: false },
    { path: 'notes/new.txt', create: true },
  ]);
  assert.deepEqual(await tabCounts(), { active: 1, review: 1, applied: 0, branches: 0 });
  assert.equal(workbench.sidebar.resolvedView.badge?.value, 1);
  assert.equal(workbench.status.text, '$(git-pull-request) Warden: 1 to review');

  await sendViewAction({ type: 'open-diff', taskId: task.id, path: 'README.md' });
  const diff = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  assert(diff instanceof vscode.TabInputTextDiff, 'review uses the native diff editor');
  assert.equal(diff.original.fsPath.toLowerCase(), readme.toLowerCase(), 'the left side is the user file as it is');
  assert.equal(diff.modified.scheme, 'warden-review', 'the right side is a read-only snapshot');
  assert.equal((await vscode.workspace.openTextDocument(diff.modified)).getText(), 'Proposed\n');

  await sendViewAction({ type: 'open-diff', taskId: task.id, path: 'notes/new.txt' });
  const creation = vscode.window.tabGroups.activeTabGroup.activeTab.input;
  assert.equal((await vscode.workspace.openTextDocument(creation.original)).getText(), '');
  assert.equal((await vscode.workspace.openTextDocument(creation.modified)).getText(), 'New\n');

  console.log('Checking inline diff comments: immediate send, queueing while agent works, cancelling queued comments and automatic flush');
  await sendViewAction({ type: 'open-diff', taskId: task.id, path: 'README.md' });
  const activeDiff = vscode.window.tabGroups.activeTabGroup.activeTab.input;
  const readmeOriginalDoc = await vscode.workspace.openTextDocument(activeDiff.original);
  const readmeProposedDoc = await vscode.workspace.openTextDocument(activeDiff.modified);
  assert.equal((await workbench.reviewComments.provideCommentingRanges(readmeProposedDoc)).length, 1, 'proposed snapshot accepts inline comments');
  assert.equal((await workbench.reviewComments.provideCommentingRanges(readmeOriginalDoc)).length, 1, 'original side in review diff accepts inline comments');

  const thread1 = workbench.reviewComments.createThread(activeDiff.modified, new vscode.Range(0, 0, 0, 8));
  await vscode.commands.executeCommand('warden.submitDiffComment', { thread: thread1, text: 'WAIT_FOR_GATE: inspect greeting' });
  assert.equal(thread1.label, 'Sent to agent');
  assert.equal(thread1.canReply, false);
  await eventually(() => exists(`${fixture.journal}.working`), 'the agent to begin working on the first inline comment');
  assert(workbench.state().running.includes(task.id), 'an immediate inline comment resumes the agent turn');

  const thread2 = workbench.reviewComments.createThread(creation.modified, new vscode.Range(0, 0, 0, 3));
  await vscode.commands.executeCommand('warden.submitDiffComment', { thread: thread2, text: 'Revise note in queued comment' });
  const thread3 = workbench.reviewComments.createThread(activeDiff.original, new vscode.Range(0, 0, 0, 8));
  await vscode.commands.executeCommand('warden.submitDiffComment', { thread: thread3, text: 'Cancelled queued comment' });
  assert.equal(thread2.label, 'Queued · sends when agent returns');
  assert.equal(workbench.state().queuedComments[task.id], 2);
  assert.match((await model()).cards[0].statusLabel, /2 queued comments/);

  await vscode.commands.executeCommand('warden.deleteQueuedDiffComment', thread3);
  assert.equal(workbench.state().queuedComments[task.id], 1);
  assert.match((await model()).cards[0].statusLabel, /1 queued comment/);

  await fs.writeFile(`${fixture.journal}.release`, 'go');
  await eventually(() => workbench.state().reviewing.includes(task.id), 'the queued comment to flush automatically and reach the next review');
  const submittedFeedback = await submits();
  assert(
    submittedFeedback.some((row) => row.includes('README.md:1 (proposed file)') && row.includes('> 1 | Proposed') && row.includes('WAIT_FOR_GATE')),
    'first inline comment carried file, line, side and quoted snippet',
  );
  assert(
    submittedFeedback.some((row) => row.includes('notes/new.txt:1 (proposed file)') && row.includes('Revise note in queued comment')),
    'queued comment flushed automatically as soon as the agent returned',
  );
  assert(!submittedFeedback.some((row) => row.includes('Cancelled queued comment')), 'cancelled queued comment was never sent to the agent');
  await eventually(
    () => vscode.workspace.openTextDocument(creation.modified).then((doc) => doc.getText() === 'Revised note\n'),
    'the open diff snapshot to refresh live in place',
  );

  console.log('Checking that a background task finishing never steals focus from an open review diff, and Reject discards a task result directly');
  await sendViewAction({ type: 'open-diff', taskId: task.id, path: 'README.md' });
  const focusedDiffTabBefore = vscode.window.tabGroups.activeTabGroup.activeTab;
  assert(focusedDiffTabBefore?.input instanceof vscode.TabInputTextDiff, 'Task 1 diff editor is active before starting background Task 2');
  const focusedModifiedUriBefore = focusedDiffTabBefore.input.modified.toString();

  await sendViewAction({
    type: 'create-task',
    requestId: 'req-bg-reject',
    prompt: 'Branch task',
  });
  const bgTaskId = workbench.tasks.at(-1).id;
  await eventually(() => workbench.state().reviewing.includes(bgTaskId), 'background task to finish and enter Ready for Review');

  const focusedDiffTabAfter = vscode.window.tabGroups.activeTabGroup.activeTab;
  assert(
    focusedDiffTabAfter?.input instanceof vscode.TabInputTextDiff && focusedDiffTabAfter.input.modified.toString() === focusedModifiedUriBefore,
    'background task finishing did not steal focus away from the active Task 1 review diff',
  );

  // Rejecting the background single-run task discards its result and deletes the task without any prompt or file write.
  workbench.confirm = async () => {
    throw new Error('Reject must not open a Delete Task confirmation modal');
  };
  workbench.ask = async () => {
    throw new Error('Reject must not open a feedback input box');
  };
  await sendViewAction({ type: 'reject-edits', taskId: bgTaskId });
  await eventually(() => !workbench.tasks.some((row) => row.id === bgTaskId), 'Reject to discard and remove the single-run task');
  assert.equal(await read(readme), 'Baseline\n');
  assert.equal(await exists(added), false);

  console.log('Checking automatic re-proposal when a saved file conflicts with a pending submission');
  await fs.writeFile(readme, 'Changed by the user\n');
  await eventually(
    () => submits().then((rows) => rows.some((row) => row.includes('Edit #1 cannot be applied'))),
    'the stale edit notice to reach the agent automatically without clicking Accept',
  );
  assert.equal(await read(readme), 'Changed by the user\n', 'conflicting disk save leaves user file intact while agent repairs');
  assert.equal(await exists(added), false);
  assert.equal(workbench.tasks[0].status, 'open');
  await eventually(
    async () => workbench.state().reviewing.includes(task.id) && (await model()).cards[0]?.summary === 'Updated against current file',
    'the repaired submission to return to Ready for Review automatically',
  );

  console.log('Checking that an unsaved editor blocks acceptance and surfaces on the Review Card');
  const editor = await vscode.window.showTextDocument(vscode.Uri.file(readme));
  await editor.edit((edit) => edit.insert(new vscode.Position(0, 0), 'Unsaved '));
  await sendViewAction({ type: 'accept-edits', taskId: task.id });
  assert.match((await model()).cards[0].notices[0] ?? '', /Save or revert README\.md/);
  assert(workbench.state().reviewing.includes(task.id), 'a refused acceptance leaves the submission waiting');
  await vscode.commands.executeCommand('workbench.action.files.revert');

  console.log('Checking acceptance, Applied footer collapse and automatic session cleanup');
  await sendViewAction({ type: 'accept-edits', taskId: task.id });
  await eventually(() => workbench.tasks[0]?.status === 'applied', 'the task to finish');
  await eventually(() => agentRows().find(([action]) => action === 'processes')?.[1] === '1 running', 'the task agent process to exit after acceptance');
  assert.equal(await read(readme), 'Proposed\n');
  assert.equal(await read(added), 'Revised note\n');
  const afterAccept = await model();
  assert.deepEqual(afterAccept.cards, [], 'applied tasks leave the active card list');
  assert.deepEqual(afterAccept.applied, [{ id: task.id, title: 'Rename the greeting' }]);
  assert.deepEqual(await tabCounts(), { active: 0, review: 0, applied: 1, branches: 0 });
  assert.equal(workbench.sidebar.resolvedView.badge, undefined);

  console.log('Checking Stop on a Running Card during setup and mid-turn, plus No Submission cards');
  workbench.ask = async () => 'Hold task';
  await vscode.commands.executeCommand('warden.createTask');
  const earlyStopTask = workbench.tasks.at(-1);
  await sendViewAction({ type: 'stop-task', taskId: earlyStopTask.id });
  await eventually(() => !workbench.state().running.includes(earlyStopTask.id), 'the early-stopped task to end');
  assert.equal((await model()).cards[0].status, 'stopped');
  workbench.confirm = async () => true;
  await sendViewAction({ type: 'delete-task', taskId: earlyStopTask.id });

  await sendViewAction({ type: 'create-task', requestId: 'req-hold', prompt: 'Hold task' });
  const heldTask = workbench.tasks.at(-1);
  await eventually(
    () => workbench.state().running.includes(heldTask.id) && agentRows().find(([action]) => action === 'processes')?.[1] === '2 running',
    'the held task agent process to be running',
  );
  assert.equal((await model()).cards[0].status, 'running');
  assert.equal((await model()).cards[0].canStop, true);
  await sendViewAction({ type: 'stop-task', taskId: heldTask.id });
  await eventually(() => !workbench.state().running.includes(heldTask.id), 'the stopped task to end');
  assert.equal((await model()).cards[0].status, 'stopped');
  assert.equal(agentRows().find(([action]) => action === 'processes')?.[1], '1 running');
  await sendViewAction({ type: 'delete-task', taskId: heldTask.id });

  await sendViewAction({ type: 'create-task', requestId: 'req-nosub', prompt: 'Talk without submitting' });
  const unsubmittedTask = workbench.tasks.at(-1);
  await eventually(() => workbench.state().activity[unsubmittedTask.id] === 'No Submission', 'the unsubmitted turn to finish');
  const noSubCard = (await model()).cards[0];
  assert.equal(noSubCard.status, 'no_submission');
  assert.match(noSubCard.summary ?? '', /Please clarify which file to change\./);
  assert.equal(agentRows().find(([action]) => action === 'processes')?.[1], '1 running');
  await sendViewAction({ type: 'delete-task', taskId: unsubmittedTask.id });

  console.log('Checking ordering and deletion of a running card');
  await sendViewAction({ type: 'create-task', requestId: 'req-second', prompt: 'Second task' });
  const second = workbench.tasks[1];
  await eventually(() => workbench.state().running.includes(second.id), 'the second task to start');
  await sendViewAction({ type: 'move-task', taskId: second.id, offset: -1 });
  assert.deepEqual(
    workbench.tasks.map((row) => row.title),
    ['Second task', 'Rename the greeting'],
  );
  workbench.confirm = async () => false;
  await sendViewAction({ type: 'delete-task', taskId: second.id });
  assert.equal(workbench.tasks.length, 2, 'declining the confirmation deletes nothing');
  workbench.confirm = async () => true;
  await sendViewAction({ type: 'delete-task', taskId: second.id });
  assert.deepEqual(
    workbench.tasks.map((row) => row.id),
    [task.id],
  );
  assert.equal(await read(readme), 'Proposed\n', 'deleting a task leaves the user files alone');

  console.log('Checking that clicking Implement with Warden on a TODO pre-fills the sidebar composer instead of starting immediately');
  const source = path.join(fixture.root, 'greet.js');
  await fs.writeFile(source, 'const TODO = 1;\n// TODO: greet by name\n');
  const document = await vscode.workspace.openTextDocument(source);
  const lenses = (await vscode.commands.executeCommand('vscode.executeCodeLensProvider', document.uri)).filter(
    (lens) => lens.command?.command === 'warden.implementTodo',
  );
  assert.deepEqual(
    lenses.map((lens) => [lens.range.start.line, lens.command.title]),
    [[1, 'Implement with Warden']],
    'only the comment gets the action',
  );
  await vscode.commands.executeCommand(lenses[0].command.command, ...lenses[0].command.arguments);
  assert.equal(workbench.tasks.length, 1, 'clicking Implement with Warden pre-fills the composer without starting a task automatically');
  assert.equal(
    workbench.sidebar.composerDraft,
    'Propose edits that implement the TODO comment at greet.js:2 and remove the comment:\n\n// TODO: greet by name',
  );
  await sendViewAction({ type: 'create-task', requestId: 'req-todo', prompt: workbench.sidebar.composerDraft });
  assert.equal(workbench.sidebar.composerDraft, '', 'submitting the composer clears the stored composer draft');
  const todoTask = workbench.tasks.at(-1);
  assert.equal(todoTask.title, 'greet by name');
  await eventually(() => workbench.state().reviewing.includes(todoTask.id), 'the submitted TODO task to reach review');
  assert.equal(await read(source), 'const TODO = 1;\n// TODO: greet by name\n', 'submitting changes no file before acceptance');
  await sendViewAction({ type: 'accept-edits', taskId: todoTask.id });
  await eventually(() => workbench.tasks.find((row) => row.id === todoTask.id)?.status === 'applied', 'the TODO task to apply');
  assert.match(await read(source), /export const greet/);
  await fs.writeFile(source, 'const TODO = 1;\n');
  await eventually(() => vscode.workspace.openTextDocument(source).then((row) => row.getText() === 'const TODO = 1;\n'), 'the reloaded file');
  await vscode.commands.executeCommand(lenses[0].command.command, ...lenses[0].command.arguments);
  assert.equal(workbench.tasks.length, 2, 'a stale lens creates nothing');
  assert.equal(workbench.sidebar.composerDraft, '', 'a stale lens leaves the composer untouched');
  assert.match(workbench.state().errors[0]?.message ?? '', /no TODO on this line/);

  console.log('Checking that tasks follow the checked-out branch');
  assert.equal(workbench.state().branch, null, 'a folder without a repository has no branch');
  const checkout = async (branch) => {
    const gitDir = path.join(fixture.root, '.git');
    const lock = path.join(gitDir, 'HEAD.lock');
    const head = path.join(gitDir, 'HEAD');
    await fs.mkdir(gitDir, { recursive: true });
    await fs.writeFile(lock, `ref: refs/heads/${branch}\n`);
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.rename(lock, head);
        break;
      } catch (error) {
        if (attempt + 1 >= 6 || !['EPERM', 'EACCES', 'EBUSY'].includes(error?.code ?? '')) throw error;
        await new Promise((resolve) => setTimeout(resolve, 25 * 2 ** attempt));
      }
    }
  };
  await checkout('main');
  await sendViewAction({ type: 'create-task', requestId: 'req-branch', prompt: 'Branch task' });
  const branchTask = workbench.tasks.at(-1);
  const branchFile = path.join(fixture.root, 'notes', 'branch.txt');
  assert.equal(branchTask.branch, 'main', 'a task records the branch it was created on');
  assert.equal(workbench.state().branch, 'main', 'creating a task discovers the repository branch');
  await eventually(() => workbench.state().reviewing.includes(branchTask.id), 'the branch submission');
  assert.equal((await model()).cards[0]?.title, 'Branch task');

  await checkout('feature');
  await eventually(() => workbench.state().branch === 'feature', 'the checkout to be noticed without a command');
  const onFeature = await model();
  assert.deepEqual(onFeature.cards, [], 'the main branch task leaves the active cards on feature');
  assert.deepEqual(onFeature.branches, [
    {
      branch: 'main',
      tasks: [{ id: branchTask.id, title: 'Branch task', statusLabel: 'Review waiting', canStop: false }],
    },
  ]);
  assert.deepEqual(await tabCounts(), { active: 0, review: 0, applied: 2, branches: 1 });

  await sendViewAction({ type: 'accept-edits', taskId: branchTask.id });
  assert.match(workbench.state().errors.find((row) => row.scope === `task:${branchTask.id}`)?.message ?? '', /^Check out main to continue/);
  assert.equal(await exists(branchFile), false, 'accepting from another branch writes nothing');
  assert(workbench.conversations.review(root, branchTask.id), 'the submission keeps waiting');

  await sendViewAction({ type: 'move-task-to-branch', taskId: branchTask.id });
  assert.equal(workbench.tasks.at(-1).branch, 'feature');
  await eventually(() => workbench.state().reviewing.includes(branchTask.id), 'the submission to appear on the moved branch');
  assert.equal((await model()).cards[0]?.id, branchTask.id);

  await checkout('other');
  await eventually(() => !workbench.state().reviewing.includes(branchTask.id), 'the submission to leave the review list');
  await checkout('feature');
  await eventually(() => workbench.state().reviewing.includes(branchTask.id), 'the submission to return on its branch');
  await sendViewAction({ type: 'accept-edits', taskId: branchTask.id });
  await eventually(() => workbench.tasks.at(-1).status === 'applied', 'the branch task to finish');
  assert.equal(await read(branchFile), 'Branch\n');

  console.log('Checking Multi-Run: Option A composer toggle, parallel candidate tabs, targeted diffs/rejection/stop, and sibling cleanup on accept');
  assert.equal((await model()).multiRunEnabled, false);
  assert.equal((await model()).multiRunCount, 0);
  await vscode.workspace.getConfiguration('warden').update(
    'multiRunAgents',
    [
      { agent: 'fixture', label: 'Minimal', prompt: 'VARIANT_MINIMAL' },
      { agent: 'fixture', label: 'Thorough', prompt: 'VARIANT_THOROUGH' },
      { agent: 'fixture', label: 'Explorer', prompt: 'VARIANT_HOLD' },
    ],
    vscode.ConfigurationTarget.Global,
  );
  await eventually(async () => (await model()).multiRunCount === 3, 'the Multi-Run slot count to update');
  await sendViewAction({ type: 'toggle-multi-run' });
  assert.equal((await model()).multiRunEnabled, true, 'toggling Multi-Run activates parallel candidate mode');

  await sendViewAction({ type: 'create-task', requestId: 'req-multi', prompt: 'Multi-run greeting' });
  const multiTask = workbench.tasks.at(-1);
  assert.equal(multiTask.title, 'Multi-run greeting');

  await eventually(async () => {
    const card = (await model()).cards.find((row) => row.id === multiTask.id);
    return (
      card?.candidates?.length === 3 &&
      card.candidates[0]?.status === 'review' &&
      card.candidates[1]?.status === 'review' &&
      card.candidates[2]?.status === 'running'
    );
  }, 'two Multi-Run candidates to submit while the third stays running');

  const multiCard = (await model()).cards.find((row) => row.id === multiTask.id);
  assert.equal(multiCard.status, 'review');
  assert.equal(multiCard.statusLabel, 'Ready for Review · 2/3');
  assert.equal(multiCard.canStop, true);
  assert.equal(workbench.sidebar.resolvedView.badge?.value, 1, 'multiple ready candidates on one task still count as 1 task to review');
  await eventually(
    () => agentRows().find(([action]) => action === 'processes')?.[1] === '2 running',
    'submitted candidates close their processes while the held candidate keeps running alongside the workbench connection',
  );

  await sendViewAction({ type: 'open-diff', taskId: multiTask.id, runId: 'run-1', path: 'README.md' });
  const diffCand1 = vscode.window.tabGroups.activeTabGroup.activeTab.input;
  assert.equal((await vscode.workspace.openTextDocument(diffCand1.modified)).getText(), 'Minimal Greeting\n');

  await sendViewAction({ type: 'open-diff', taskId: multiTask.id, runId: 'run-2', path: 'README.md' });
  const diffCand2 = vscode.window.tabGroups.activeTabGroup.activeTab.input;
  assert.equal((await vscode.workspace.openTextDocument(diffCand2.modified)).getText(), 'Thorough Greeting\n');

  // Inline diff comment on Candidate #1 revises only Candidate #1 while Candidate #2 stays Ready for Review.
  const cand1Thread = workbench.reviewComments.createThread(diffCand1.modified, new vscode.Range(0, 0, 0, 8));
  await vscode.commands.executeCommand('warden.submitDiffComment', { thread: cand1Thread, text: 'Add exclamation' });
  await eventually(async () => {
    const card = (await model()).cards.find((row) => row.id === multiTask.id);
    return card?.candidates?.[0]?.summary === 'Revised minimal greeting' && card.candidates[1]?.status === 'review';
  }, 'Candidate #1 to resubmit after targeted inline diff comment');

  // Rejecting Candidate #2 discards only Candidate #2 (closing its session) while Candidate #1 stays Ready for Review.
  await sendViewAction({ type: 'reject-edits', taskId: multiTask.id, runId: 'run-2' });
  await eventually(async () => {
    const card = (await model()).cards.find((row) => row.id === multiTask.id);
    return card?.candidates?.[1]?.status === 'rejected' && card?.candidates?.[0]?.status === 'review';
  }, 'Candidate #2 to be rejected and discarded without affecting Candidate #1');

  // Stopping Candidate #3 stops only that candidate subprocess.
  await sendViewAction({ type: 'stop-task', taskId: multiTask.id, runId: 'run-3' });
  await eventually(async () => {
    const card = (await model()).cards.find((row) => row.id === multiTask.id);
    return card?.candidates?.[2]?.status === 'stopped' && agentRows().find(([action]) => action === 'processes')?.[1] === '1 running';
  }, 'Candidate #3 to stop independently');

  // Accepting Candidate #1 writes its edits, automatically terminates sibling Candidate #2, and marks the task Applied.
  const multiNote = path.join(fixture.root, 'notes', 'multi.txt');
  await sendViewAction({ type: 'accept-edits', taskId: multiTask.id, runId: 'run-1' });
  await eventually(() => workbench.tasks.find((row) => row.id === multiTask.id)?.status === 'applied', 'the Multi-Run task to apply');
  await eventually(
    () => agentRows().find(([action]) => action === 'processes')?.[1] === '1 running',
    'all sibling candidate subprocesses to exit automatically upon acceptance',
  );
  assert.equal(await read(readme), 'Minimal Greeting!\n');
  assert.equal(await exists(multiNote), false, 'unaccepted sibling candidate files are never written');

  await sendViewAction({ type: 'toggle-multi-run' });
  assert.equal((await model()).multiRunEnabled, false);

  console.log('Checking TODO prefill into the sidebar composer followed by toggling Multi-Run ON and submitting');
  await fs.writeFile(source, 'const TODO = 1;\n// TODO: greet by name\n');
  await eventually(
    () => vscode.workspace.openTextDocument(source).then((row) => row.getText() === 'const TODO = 1;\n// TODO: greet by name\n'),
    'the restored TODO file',
  );
  const todoDoc = await vscode.workspace.openTextDocument(source);
  const singleLenses = (await vscode.commands.executeCommand('vscode.executeCodeLensProvider', todoDoc.uri)).filter((lens) =>
    lens.command?.command?.startsWith('warden.implementTodo'),
  );
  assert.deepEqual(
    singleLenses.map((lens) => [lens.command.command, lens.command.title]),
    [['warden.implementTodo', 'Implement with Warden']],
    'TODO comments keep a single Implement with Warden CodeLens that pre-fills the composer',
  );

  await vscode.commands.executeCommand(singleLenses[0].command.command, ...singleLenses[0].command.arguments);
  assert.equal(
    workbench.sidebar.composerDraft,
    'Propose edits that implement the TODO comment at greet.js:2 and remove the comment:\n\n// TODO: greet by name',
  );
  await sendViewAction({ type: 'toggle-multi-run' });
  assert.equal((await model()).multiRunEnabled, true);
  await sendViewAction({ type: 'create-task', requestId: 'req-todo-multi', prompt: workbench.sidebar.composerDraft });
  const multiTodoTask = workbench.tasks.at(-1);
  assert.equal(multiTodoTask.title, 'greet by name');
  await eventually(async () => {
    const card = (await model()).cards.find((row) => row.id === multiTodoTask.id);
    return card?.candidates?.length === 3 && card.candidates[0]?.status === 'review' && card.candidates[1]?.status === 'review';
  }, 'submitting the pre-filled TODO prompt with Multi-Run ON to launch all 3 candidate agents');

  await sendViewAction({ type: 'accept-edits', taskId: multiTodoTask.id, runId: 'run-1' });
  await eventually(() => workbench.tasks.find((row) => row.id === multiTodoTask.id)?.status === 'applied', 'the Multi-Run TODO task to apply');
  await eventually(() => agentRows().find(([action]) => action === 'processes')?.[1] === '1 running', 'sibling TODO candidate subprocesses to exit');
  assert.match(await read(source), /export const greet/);

  await sendViewAction({ type: 'toggle-multi-run' });
  assert.equal((await model()).multiRunEnabled, false);

  console.log('Checking Agent Task Naming (set_title), live Editing file + editCount progress, and manual Rename locking');
  await sendViewAction({
    type: 'create-task',
    requestId: 'req-named',
    prompt: 'Long verbose prompt: please update the greeting line in README.md with a clean title',
  });
  const namedTaskId = workbench.tasks.at(-1).id;
  await eventually(() => exists(`${fixture.journal}.naming-wait`), 'the running task to pause before calling set_title');
  const beforeNamingCard = (await model()).cards.find((row) => row.id === namedTaskId);
  assert.equal(beforeNamingCard?.naming, true, 'a running task awaits set_title in the Naming task… state');

  await fs.writeFile(`${fixture.journal}.do-name`, 'go');
  await eventually(() => exists(`${fixture.journal}.named-progress`), 'the agent to call set_title and add_edit');
  await eventually(async () => {
    const card = (await model()).cards.find((row) => row.id === namedTaskId);
    return card?.naming === undefined && card?.title === 'Agent-named greeting update' && card?.statusLabel === 'Editing README.md' && card?.editCount === 1;
  }, 'the running card to update live with the agent-assigned title, active file and proposed edit count');

  // Manually renaming the task locks the title so a later set_title call from the agent cannot overwrite it.
  workbench.ask = async () => 'User-locked greeting title';
  await vscode.commands.executeCommand('warden.renameTask', namedTaskId);
  assert.equal(workbench.tasks.find((row) => row.id === namedTaskId)?.title, 'User-locked greeting title');

  await fs.writeFile(`${fixture.journal}.do-submit`, 'go');
  await eventually(() => workbench.state().reviewing.includes(namedTaskId), 'the named task to reach review');
  assert.equal(
    workbench.tasks.find((row) => row.id === namedTaskId)?.title,
    'User-locked greeting title',
    'user rename stays locked against subsequent agent set_title calls',
  );
  await sendViewAction({ type: 'accept-edits', taskId: namedTaskId });
  await eventually(() => workbench.tasks.find((row) => row.id === namedTaskId)?.status === 'applied', 'the named task to apply');
  assert.equal(await read(readme), 'Named Greeting\n');

  console.log('Checking non-conflicting disk save live diff refresh vs automatic conflict re-proposal');
  await fs.writeFile(readme, 'Header: v1\nBody: keep\nFooter: v1\n');
  await sendViewAction({ type: 'create-task', requestId: 'req-footer', prompt: 'Edit footer line' });
  const footerTaskId = workbench.tasks.at(-1).id;
  await eventually(() => workbench.state().reviewing.includes(footerTaskId), 'the footer task to reach review');
  await sendViewAction({ type: 'open-diff', taskId: footerTaskId, path: 'README.md' });
  const footerDiff = vscode.window.tabGroups.activeTabGroup.activeTab.input;
  assert.equal((await vscode.workspace.openTextDocument(footerDiff.modified)).getText(), 'Header: v1\nBody: keep\nFooter: v2\n');

  // Non-conflicting disk save updates open diff snapshot in place without re-running the agent.
  await fs.writeFile(readme, 'Header: v2\nBody: keep\nFooter: v1\n');
  await eventually(
    () => vscode.workspace.openTextDocument(footerDiff.modified).then((doc) => doc.getText() === 'Header: v2\nBody: keep\nFooter: v2\n'),
    'open proposed diff snapshot to refresh live after non-conflicting disk save',
  );
  assert.equal((await model()).cards.find((row) => row.id === footerTaskId)?.summary, 'Update footer line', 'non-conflicting save did not re-run agent');

  // Conflicting disk save automatically sends unmatched edits to the agent and refreshes the open diff snapshot when repaired.
  await fs.writeFile(readme, 'Header: v2\nBody: keep\nFooter: conflict\n');
  await eventually(
    async () =>
      (await model()).cards.find((row) => row.id === footerTaskId)?.summary === 'Repaired footer line' &&
      (await vscode.workspace.openTextDocument(footerDiff.modified)).getText() === 'Header: v2\nBody: keep\nFooter: v2\n',
    'conflicting disk save to automatically re-propose and update open diff snapshot',
  );
  await sendViewAction({ type: 'reject-edits', taskId: footerTaskId });
  await eventually(() => !workbench.tasks.some((row) => row.id === footerTaskId), 'Reject to clean up footer task');

  console.log('Checking composer input history persistence and deduplication across composer, TODO prefill and New Task');
  workbench.ask = async () => undefined;
  await vscode.commands.executeCommand('warden.createTask');
  workbench.ask = async () => '   ';
  await vscode.commands.executeCommand('warden.createTask');
  await vscode.workspace
    .getConfiguration('warden')
    .update('multiRunAgents', [{ agent: 'missing-profile', label: 'Broken' }], vscode.ConfigurationTarget.Global);
  await sendViewAction({ type: 'toggle-multi-run' });
  await sendViewAction({ type: 'create-task', requestId: 'req-fail-history', prompt: 'Uncreated broken multi-run prompt' });
  await sendViewAction({ type: 'toggle-multi-run' });
  await vscode.workspace.getConfiguration('warden').update('multiRunAgents', [], vscode.ConfigurationTarget.Global);

  const expectedTail = [
    'Multi-run greeting',
    'Propose edits that implement the TODO comment at greet.js:2 and remove the comment:\n\n// TODO: greet by name',
    'Long verbose prompt: please update the greeting line in README.md with a clean title',
    'Edit footer line',
  ];
  const recordedHistory = (await model()).inputHistory;
  assert(Array.isArray(recordedHistory) && recordedHistory.length >= expectedTail.length, 'ready view model exposes submitted input history');
  assert.deepEqual(recordedHistory.slice(-expectedTail.length), expectedTail, 'recent composer and pre-filled TODO prompts are recorded in order');
  assert(!recordedHistory.includes('Uncreated broken multi-run prompt'), 'failed task creations that never start a task do not pollute input history');
  assert.equal(
    recordedHistory.filter((entry) => entry === 'Branch task').length,
    1,
    're-submitting an identical prompt deduplicates it to its latest position',
  );
  assert.deepEqual(
    workbench.workspaceState.get('warden.inputHistory'),
    recordedHistory,
    'input history persists in workspaceState for recall across window reloads',
  );

  console.log(
    'Checking Two-Sided Workbench: user-controlled flipping, Plan view composer, native Markdown diff & comments, step dispatch, editor sync and branch isolation',
  );
  assert.equal((await model()).face, 'tasks', 'Workbench starts on the Tasks face by default');
  assert.equal((await model()).plan, undefined, 'no plan exists on the checked-out branch initially');

  await vscode.commands.executeCommand('warden.showPlanView');
  assert.equal((await model()).face, 'plan', 'Switch to Plan View flips to the Plan face');
  assert.equal(workbench.workspaceState.get('warden.viewFace'), 'plan', 'selected face persists in workspaceState');

  // Creating a plan task from the Plan composer keeps the user on the Plan face, records planInputHistory separately, and renders in planCards.
  await sendViewAction({ type: 'create-plan-task', requestId: 'req-plan-1', prompt: 'Plan greeting rollout' });
  const planTask = workbench.tasks.at(-1);
  await eventually(() => workbench.state().reviewing.includes(planTask.id), 'the plan task to submit warden:plan.md for review');
  const planReviewModel = await model();
  assert.equal(planReviewModel.face, 'plan', 'plan submission never auto-flips away from the Plan face');
  assert.deepEqual(planReviewModel.planInputHistory, ['Plan greeting rollout'], 'plan composer history is stored independently');
  assert(!planReviewModel.inputHistory?.includes('Plan greeting rollout'), 'plan prompts do not pollute task composer history');
  assert.equal(planReviewModel.planCards?.length, 1, 'active/reviewing plan card renders directly on the Plan face');
  assert.deepEqual(planReviewModel.planCards[0].files, [{ path: 'warden:plan.md', create: true }]);

  // Opening diff on warden:plan.md opens native vscode.diff on .md and supports inline diff comments!
  await sendViewAction({ type: 'open-diff', taskId: planTask.id, path: 'warden:plan.md' });
  const planDiff = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  assert(planDiff instanceof vscode.TabInputTextDiff, 'plan review uses VS Code native diff editor');
  assert.match(planDiff.modified.path, /\/plan\.md$/, 'plan diff snapshot uses .md extension for Markdown highlighting');
  assert.match((await vscode.workspace.openTextDocument(planDiff.modified)).getText(), /# Release Plan/);

  const planCommentThread = workbench.reviewComments.createThread(planDiff.modified, new vscode.Range(5, 0, 5, 10));
  await vscode.commands.executeCommand('warden.submitDiffComment', { thread: planCommentThread, text: 'Add third step' });
  await eventually(
    async () =>
      workbench.state().reviewing.includes(planTask.id) &&
      (await vscode.workspace.openTextDocument(planDiff.modified)).getText().includes('Verify release notes'),
    'inline diff comment on warden:plan.md to revise the proposed plan in place',
  );

  // Accepting the plan writes the external branch plan without touching workspace files and without flipping faces.
  await sendViewAction({ type: 'accept-edits', taskId: planTask.id });
  await eventually(() => workbench.tasks.find((row) => row.id === planTask.id)?.status === 'applied', 'the plan task to apply');
  assert.equal(await exists(path.join(fixture.root, 'plan.md')), false, 'external branch plan never creates plan.md inside the user folder');

  const activePlanModel = await model();
  assert.equal(activePlanModel.face, 'plan', 'accepting a plan keeps the user on the Plan face');
  assert.equal(activePlanModel.plan?.title, 'Release Plan');
  assert.equal(activePlanModel.plan?.totalSteps, 3);
  assert.equal(activePlanModel.plan?.completedSteps, 0);
  assert.equal(activePlanModel.plan?.sections[0]?.steps[0]?.text, 'Update greeting header');
  assert.equal(activePlanModel.plan?.sections[0]?.steps[0]?.status, 'todo');

  // Starting a planned step launches a background task without flipping faces, tracks step status, and updates code + plan atomically on accept.
  const firstStep = activePlanModel.plan.sections[0].steps[0];
  await sendViewAction({ type: 'start-plan-step', line: firstStep.line, stepText: firstStep.text });
  const stepTask = workbench.tasks.at(-1);
  assert.equal(stepTask.title, 'Update greeting header');
  assert.equal((await model()).face, 'plan', 'starting a step never auto-flips to the Tasks face');

  await eventually(() => workbench.state().reviewing.includes(stepTask.id), 'the planned step task to reach review');
  const stepReviewModel = await model();
  assert.equal(stepReviewModel.face, 'plan', 'a step reaching Ready for Review never auto-flips faces');
  assert.deepEqual(
    stepReviewModel.plan?.sections[0]?.steps.map((s) => [s.text, s.status, s.taskId]),
    [
      ['Update greeting header', 'review', stepTask.id],
      ['Add rollout note', 'todo', undefined],
      ['Verify release notes', 'todo', undefined],
    ],
  );

  await sendViewAction({ type: 'accept-edits', taskId: stepTask.id });
  await eventually(() => workbench.tasks.find((row) => row.id === stepTask.id)?.status === 'applied', 'the planned step task to apply');
  assert.equal(await read(path.join(fixture.root, 'notes', 'planned-step.txt')), 'Completed: Update greeting header\n');
  const afterStepModel = await model();
  assert.equal(afterStepModel.plan?.completedSteps, 1);
  assert.equal(afterStepModel.plan?.sections[0]?.steps[0]?.status, 'done');

  // Opening the branch plan directly in the editor and saving edits refreshes the structured Plan view live.
  await sendViewAction({ type: 'open-plan-editor' });
  const planEditor = vscode.window.activeTextEditor;
  assert(planEditor?.document.uri.fsPath.endsWith('.md'), 'open-plan-editor opens the external Markdown plan file');
  await planEditor.edit((eb) => eb.replace(new vscode.Range(0, 0, 0, '# Release Plan'.length), '# Edited Release Plan'));
  await planEditor.document.save();
  await eventually(async () => (await model()).plan?.title === 'Edited Release Plan', 'saving the plan file in VS Code to refresh the Plan view live');

  // Branch checkouts isolate branch plans automatically.
  await checkout('other');
  await eventually(
    async () => workbench.state().branch === 'other' && (await model()).plan === undefined,
    'checking out another branch to show its own empty plan',
  );
  await checkout('feature');
  await eventually(
    async () => workbench.state().branch === 'feature' && (await model()).plan?.title === 'Edited Release Plan',
    'returning to the branch to restore its plan',
  );

  // Clear Plan removes the branch plan after confirmation; Toggle Plan View flips back to Tasks cleanly.
  workbench.confirm = async () => false;
  await sendViewAction({ type: 'clear-plan' });
  assert.equal((await model()).plan?.title, 'Edited Release Plan', 'declining Clear Plan keeps the branch plan');
  workbench.confirm = async () => true;
  await sendViewAction({ type: 'clear-plan' });
  await eventually(async () => (await model()).plan === undefined, 'confirming Clear Plan removes the branch plan');

  await vscode.commands.executeCommand('warden.togglePlanView');
  assert.equal((await model()).face, 'tasks', 'Toggle Plan View flips back to the Tasks face');

  console.log('Checking stateless CLI → VS Code live interop: detached CLI task appears in VS Code sidebar and applies from VS Code');
  const cliConfigPath = path.join(path.dirname(fixture.journal), 'cli-interop-config.json');
  await fs.writeFile(
    cliConfigPath,
    JSON.stringify({
      agent: 'acp',
      acpAgents: {
        fixture: { label: 'Test agent', command: fixture.node, args: [fixture.agent, fixture.journal, 'workbench'] },
      },
    }),
  );
  await fs.writeFile(readme, 'Baseline\n');
  await fs.rm(added, { force: true }).catch(() => undefined);
  const cliOut = await new Promise((resolveCli, rejectCli) => {
    const child = spawn(fixture.node, [...fixture.cliArgs, 'run', '--json', '--config', cliConfigPath, 'Rename the greeting'], {
      cwd: fixture.root,
      env: { ...process.env, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (d) => (out += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (err += d));
    child.once('error', rejectCli);
    child.once('close', (code) => (code === 0 ? resolveCli(JSON.parse(out)) : rejectCli(new Error(`CLI exited ${code}: ${err}`))));
  });
  await eventually(
    async () => workbench.state().reviewing.includes(cliOut.taskId) && (await model()).cards.some((c) => c.id === cliOut.taskId && c.status === 'review'),
    'detached CLI submission to appear automatically as Ready for Review in VS Code without reloading or refocusing',
  );
  await sendViewAction({ type: 'open-diff', taskId: cliOut.taskId, path: 'README.md' });
  const cliDiff = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  assert(cliDiff instanceof vscode.TabInputTextDiff, 'CLI-submitted task opens in VS Code native diff editor');
  assert.equal((await vscode.workspace.openTextDocument(cliDiff.modified)).getText(), 'Proposed\n');

  await sendViewAction({ type: 'accept-edits', taskId: cliOut.taskId });
  await eventually(() => workbench.tasks.find((row) => row.id === cliOut.taskId)?.status === 'applied', 'VS Code to apply the CLI-created submission');
  assert.equal(await read(readme), 'Proposed\n');
  assert.equal(await read(added), 'New\n');

  console.log('Checking cross-frontend stop safety: stopping a VS Code running task from the CLI stops only that task without killing the Extension Host');
  await sendViewAction({ type: 'create-task', requestId: 'req-hold-cross-stop', prompt: 'Hold task' });
  let vsHoldId;
  await eventually(() => {
    const held = workbench.tasks.find((row) => row.title === 'Hold task' && row.status === 'open');
    if (held && workbench.state().running.includes(held.id)) {
      vsHoldId = held.id;
      return true;
    }
    return false;
  }, 'Hold task to start running in VS Code');
  await new Promise((resolveStop, rejectStop) => {
    const child = spawn(fixture.node, [...fixture.cliArgs, 'stop', '--json', vsHoldId], {
      cwd: fixture.root,
      env: { ...process.env, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let err = '';
    child.stderr.setEncoding('utf8').on('data', (d) => (err += d));
    child.once('error', rejectStop);
    child.once('close', (code) => (code === 0 ? resolveStop() : rejectStop(new Error(`CLI stop exited ${code}: ${err}`))));
  });
  await eventually(
    async () => !workbench.state().running.includes(vsHoldId) && (await model()).cards.some((c) => c.id === vsHoldId && c.status === 'stopped'),
    'CLI stop to cooperatively transition the VS Code task to Stopped without terminating the VS Code Extension Host',
  );
};
