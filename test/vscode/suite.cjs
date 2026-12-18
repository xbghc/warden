const assert = require('node:assert/strict');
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

/** The whole loop in the packaged extension: task, agent proposal, native review, decision, apply. */
exports.run = async () => {
  const fixture = JSON.parse(await fs.readFile(process.env.WARDEN_VSCODE_FIXTURE, 'utf8'));
  const extension = vscode.extensions.getExtension('xbghc.warden');
  assert(extension, 'extension is installed');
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
  const taskNode = async () => (await workbench.sidebar.getChildren())[0];
  const item = async () => workbench.sidebar.getTreeItem(await taskNode());

  console.log('Checking that the workbench waits for an agent');
  // VS Code reports a Windows drive letter in lower case.
  const root = workbench.store.folder;
  assert.equal(root.toLowerCase(), fixture.root.toLowerCase());
  assert.equal(workbench.state().ready, false, 'without a configured agent the workbench is not available');
  assert.deepEqual(await workbench.sidebar.getChildren(), []);
  const agentRows = () => workbench.agentRows().map((row) => [row.action, row.description]);
  assert.deepEqual(agentRows(), [
    ['preset', 'Not Configured'],
    ['profiles', undefined],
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
  await configure([{ id: 'broken', label: 'Broken agent', command: fixture.node, args: [path.join(fixture.root, 'missing-agent.mjs')] }]);
  await eventually(() => alerts.length, 'the connection failure notification');
  assert.equal(workbench.state().agentReadiness.status, 'error');
  assert.match(alerts[0][0], /^Warden: /);
  assert.deepEqual(alerts[0][1], ['Connect ACP', 'Show Output'], 'the notification offers the retry itself');
  assert.equal(workbench.state().ready, false);
  assert.deepEqual(agentRows()[0], ['connect', 'Broken agent · Connection Failed']);
  // Rendering again must not repeat a notification the user has already seen.
  workbench.render();
  assert.deepEqual(alerts.map((row) => row[0]).slice(1), []);

  console.log('Checking the ACP connection');
  await configure([{ id: 'fixture', label: 'Test agent', command: fixture.node, args: [fixture.agent, fixture.journal] }]);
  await eventually(() => workbench.state().ready, 'the workbench ACP connection');
  assert.deepEqual(agentRows().slice(0, 2), [
    ['connect', 'Test agent · Connected'],
    ['disconnect', undefined],
  ]);
  assert.equal(alerts.length, 1, 'a successful connection is silent');

  console.log('Checking task creation and its conversation');
  workbench.ask = async () => '  Rename the greeting  ';
  await vscode.commands.executeCommand('warden.createTask');
  assert.deepEqual(
    workbench.tasks.map((task) => [task.title, task.status, task.agent]),
    [['Rename the greeting', 'open', { kind: 'acp' }]],
  );
  const task = workbench.tasks[0];
  const entry = [...workbench.conversations.entries.values()].find((row) => row.binding.taskId === task.id);
  assert.equal(entry?.surface?.location, 'sidebar', 'a new task opens its chat in the sidebar');
  await eventually(() => entry.session.snapshot().status === 'connected', 'the task agent');
  // The workbench connection opens a session too; only a task session is offered the edit tools.
  const created = (await journal()).find((row) => row.method === 'session/new' && row.params.mcpServers?.length);
  assert(created, 'the task agent received a session with the edit tools');
  assert.equal(created.params.cwd.toLowerCase(), root.toLowerCase(), 'the agent works in the user folder; no copy is made');
  assert.equal(created.params.mcpServers.length, 1, 'the edit tools reach an ACP agent as one MCP server');
  assert.deepEqual(
    agentRows().find(([action]) => action === 'processes'),
    ['processes', '2 running'],
  );

  const submit = (calls) => entry.session.send(`mcp ${JSON.stringify([...calls, ['submit', { summary: 'Change the greeting' }]])}`);
  const lastReply = () =>
    entry.session
      .snapshot()
      .record.messages.filter((message) => message.role === 'agent')
      .at(-1).text;

  console.log('Checking review and rejection');
  const first = submit([
    ['add_edit', { path: 'README.md', old_text: 'Baseline', new_text: 'Proposed' }],
    ['add_file', { path: 'notes/new.txt', content: 'New\n' }],
  ]);
  await eventually(() => workbench.state().reviewing.includes(task.id), 'the submission');
  assert.equal(await read(readme), 'Baseline\n', 'a submission changes nothing until accepted');
  assert.equal((await item()).contextValue, 'wardenTask:open:review');
  assert.equal(workbench.status.text, '$(git-pull-request) Warden: 1 to review');
  const files = await workbench.sidebar.getChildren(await taskNode());
  assert.deepEqual(
    files.map((row) => [row.kind, row.path, row.create]),
    [
      ['file', 'README.md', false],
      ['file', 'notes/new.txt', true],
    ],
  );
  await vscode.commands.executeCommand('warden.openDiff', files[0]);
  const diff = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  assert(diff instanceof vscode.TabInputTextDiff, 'review uses the native diff editor');
  assert.equal(diff.original.fsPath.toLowerCase(), readme.toLowerCase(), 'the left side is the user file as it is');
  assert.equal(diff.modified.scheme, 'warden-review', 'the right side is a read-only snapshot');
  assert.equal((await vscode.workspace.openTextDocument(diff.modified)).getText(), 'Proposed\n');
  await vscode.commands.executeCommand('warden.openDiff', files[1]);
  const creation = vscode.window.tabGroups.activeTabGroup.activeTab.input;
  assert.equal((await vscode.workspace.openTextDocument(creation.original)).getText(), '');
  assert.equal((await vscode.workspace.openTextDocument(creation.modified)).getText(), 'New\n');
  workbench.ask = async () => undefined;
  await vscode.commands.executeCommand('warden.rejectEdits', await taskNode());
  assert(workbench.state().reviewing.includes(task.id), 'dismissing the comment box decides nothing');
  workbench.ask = async () => 'Say Hello instead';
  await vscode.commands.executeCommand('warden.rejectEdits', await taskNode());
  await first;
  assert.match(lastReply(), /Say Hello instead/, 'the comment is returned to the agent as the submit result');
  assert.deepEqual(workbench.state().reviewing, []);
  assert.equal(await read(readme), 'Baseline\n');
  assert.equal(await exists(added), false);

  console.log('Checking acceptance after the user changed a file');
  await fs.writeFile(readme, 'Changed by the user\n');
  const stale = submit([]);
  await eventually(() => workbench.state().reviewing.includes(task.id), 'the second submission');
  const notices = (await workbench.sidebar.getChildren(await taskNode())).filter((row) => row.kind === 'notice');
  assert.match(notices[0]?.message ?? '', /^Edit #1 cannot be applied/);
  await vscode.commands.executeCommand('warden.acceptEdits', await taskNode());
  await stale;
  assert.match(lastReply(), /Edit #1 cannot be applied/);
  assert.equal(await read(readme), 'Changed by the user\n', 'a list with one unmatched edit applies nothing');
  assert.equal(await exists(added), false);
  assert.equal(workbench.tasks[0].status, 'open');

  console.log('Checking that an unsaved editor blocks acceptance');
  await fs.writeFile(readme, 'Baseline\n');
  const accepted = submit([]);
  await eventually(() => workbench.state().reviewing.includes(task.id), 'the third submission');
  const editor = await vscode.window.showTextDocument(vscode.Uri.file(readme));
  await editor.edit((edit) => edit.insert(new vscode.Position(0, 0), 'Unsaved '));
  await vscode.commands.executeCommand('warden.acceptEdits', await taskNode());
  assert.match(workbench.state().errors.find((error) => error.scope === `task:${task.id}`)?.message ?? '', /Save or revert README\.md/);
  assert(workbench.state().reviewing.includes(task.id), 'a refused acceptance leaves the submission waiting');
  await vscode.commands.executeCommand('workbench.action.files.revert');

  console.log('Checking acceptance');
  await vscode.commands.executeCommand('warden.acceptEdits', await taskNode());
  await accepted;
  assert.equal(await read(readme), 'Proposed\n');
  assert.equal(await read(added), 'New\n');
  await eventually(() => workbench.tasks[0]?.status === 'applied', 'the task to finish');
  await eventually(() => entry.session.snapshot().status === 'disconnected', 'the agent session to close');
  assert.equal((await item()).contextValue, 'wardenTask:applied');
  assert.equal(workbench.status.text.includes('to review') && workbench.state().reviewing.length > 0, false);
  await assert.rejects(workbench.conversations.connect(entry), /This task is finished/, 'a finished task starts no further agent session');
  // A reloaded window has no memory of the acceptance; the saved task status still refuses.
  entry.edits.finished = false;
  await assert.rejects(workbench.conversations.connect(entry), /This task is finished/);
  entry.edits.finished = true;

  console.log('Checking ordering and deletion');
  workbench.ask = async () => 'Second task';
  await vscode.commands.executeCommand('warden.createTask');
  const second = workbench.tasks[1];
  await vscode.commands.executeCommand('warden.moveTaskUp', (await workbench.sidebar.getChildren())[1]);
  assert.deepEqual(
    workbench.tasks.map((row) => row.title),
    ['Second task', 'Rename the greeting'],
  );
  workbench.confirm = async () => false;
  await vscode.commands.executeCommand('warden.deleteTask', await taskNode());
  assert.equal(workbench.tasks.length, 2, 'declining the confirmation deletes nothing');
  workbench.confirm = async () => true;
  await vscode.commands.executeCommand('warden.deleteTask', await taskNode());
  assert.deepEqual(
    workbench.tasks.map((row) => row.id),
    [task.id],
  );
  assert.equal(
    [...workbench.conversations.entries.values()].some((row) => row.binding.taskId === second.id),
    false,
    'deleting a task ends its conversation',
  );
  assert.equal(await read(readme), 'Proposed\n', 'deleting a task leaves the user files alone');
  const records = async () =>
    (await fs.readdir(path.join(workbench.store.directory, 'acp'))).filter((name) => name.endsWith('.json') && !name.includes('owner'));
  assert.equal((await records()).length, 1, 'only the remaining task keeps a conversation record');
  assert.deepEqual(await fs.readdir(path.join(workbench.store.directory, 'edits')), [`${task.id}.json`], 'a deleted task leaves no edit list');

  console.log('Checking that a TODO becomes a task');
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
  const todoTask = workbench.tasks.at(-1);
  assert.equal(todoTask.title, 'greet by name');
  const todoEntry = [...workbench.conversations.entries.values()].find((row) => row.binding.taskId === todoTask.id);
  assert.match(
    todoEntry.draft.text,
    /^Propose edits that implement the TODO comment at greet\.js:2 and remove the comment:\n\n\/\/ TODO: greet by name$/,
    'the draft points the agent at the comment',
  );
  assert.equal(await read(source), 'const TODO = 1;\n// TODO: greet by name\n', 'creating the task changes no file');
  // A lens that outlived its comment must not create a task for whatever now sits on that line.
  await fs.writeFile(source, 'const TODO = 1;\n');
  await eventually(() => vscode.workspace.openTextDocument(source).then((row) => !row.getText().includes('greet by name')), 'the reloaded file');
  await vscode.commands.executeCommand(lenses[0].command.command, ...lenses[0].command.arguments);
  assert.equal(workbench.tasks.length, 2, 'a stale lens creates nothing');
  assert.match(workbench.state().errors[0]?.message ?? '', /no TODO on this line/);

  console.log('Checking that tasks follow the checked-out branch');
  assert.equal(workbench.state().branch, null, 'a folder without a repository has no branch');
  // Git replaces HEAD by renaming a lock file over it.
  const checkout = async (branch) => {
    await fs.mkdir(path.join(fixture.root, '.git'), { recursive: true });
    await fs.writeFile(path.join(fixture.root, '.git', 'HEAD.lock'), `ref: refs/heads/${branch}\n`);
    await fs.rename(path.join(fixture.root, '.git', 'HEAD.lock'), path.join(fixture.root, '.git', 'HEAD'));
  };
  const rows = async (parent) => (await workbench.sidebar.getChildren(parent)).map((row) => (row.kind === 'branch' ? `branch:${row.branch}` : row.task.title));
  await checkout('main');
  workbench.ask = async () => 'Branch task';
  await vscode.commands.executeCommand('warden.createTask');
  const branchTask = workbench.tasks.at(-1);
  assert.equal(branchTask.branch, 'main', 'a task records the branch it was created on');
  assert.deepEqual(await rows(), ['Rename the greeting', 'greet by name', 'Branch task'], 'tasks of no branch stay beside the current branch');
  await checkout('feature');
  await eventually(() => workbench.state().branch === 'feature', 'the checkout to be noticed without a command');
  assert.deepEqual(await rows(), ['Rename the greeting', 'greet by name', 'branch:main']);
  const group = (await workbench.sidebar.getChildren()).at(-1);
  assert.deepEqual(await rows(group), ['Branch task']);
  const branchNode = (await workbench.sidebar.getChildren(group))[0];
  assert.equal(workbench.sidebar.getTreeItem(branchNode).contextValue, 'wardenTask:open:elsewhere');
  assert.match(workbench.conversations.blocked(root, branchTask.id) ?? '', /^Check out main to continue this task/, 'its chat takes no message here');
  assert.equal(workbench.conversations.blocked(root, todoTask.id), undefined, 'a task of no branch continues anywhere');
  await vscode.commands.executeCommand('warden.moveTaskToBranch', branchNode);
  assert.equal(workbench.tasks.at(-1).branch, 'feature');
  assert.deepEqual(await rows(), ['Rename the greeting', 'greet by name', 'Branch task']);
  assert.equal(workbench.conversations.blocked(root, branchTask.id), undefined);

  console.log('Checking that a submission is decided only on its branch');
  const branchEntry = [...workbench.conversations.entries.values()].find((row) => row.binding.taskId === branchTask.id);
  await eventually(() => branchEntry.session.snapshot().status === 'connected', 'the branch task agent');
  const branchFile = path.join(fixture.root, 'notes', 'branch.txt');
  const waiting = branchEntry.session.send(
    `mcp ${JSON.stringify([
      ['add_file', { path: 'notes/branch.txt', content: 'Branch\n' }],
      ['submit', { summary: 'Add a note' }],
    ])}`,
  );
  await eventually(() => workbench.state().reviewing.includes(branchTask.id), 'the branch submission');
  await checkout('other');
  await eventually(() => !workbench.state().reviewing.includes(branchTask.id), 'the submission to leave the review list');
  const away = (await workbench.sidebar.getChildren((await workbench.sidebar.getChildren()).at(-1)))[0];
  assert.equal(workbench.sidebar.getTreeItem(away).contextValue, 'wardenTask:open:elsewhere', 'no decision is offered on another branch');
  await vscode.commands.executeCommand('warden.acceptEdits', away);
  assert.match(workbench.state().errors.find((row) => row.scope === `task:${branchTask.id}`)?.message ?? '', /^Check out feature to continue/);
  assert.equal(await exists(branchFile), false, 'accepting from another branch writes nothing');
  assert(workbench.conversations.review(root, branchTask.id), 'the submission keeps waiting');
  await checkout('feature');
  await eventually(() => workbench.state().reviewing.includes(branchTask.id), 'the submission to return on its branch');
  await vscode.commands.executeCommand('warden.acceptEdits', (await workbench.sidebar.getChildren()).at(-1));
  await waiting;
  await eventually(() => workbench.tasks.at(-1).status === 'applied', 'the branch task to finish');
  assert.equal(await read(branchFile), 'Branch\n');
};
