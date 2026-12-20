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

/** The whole loop in the packaged extension: task or TODO starts immediately, native review, decision, apply, stop and no-submit termination. */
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
  const submits = () =>
    read(`${fixture.journal}.submits`)
      .then((text) => text.trim().split('\n').filter(Boolean).map(JSON.parse))
      .catch(() => []);
  const taskNode = async (index = 0) => (await workbench.sidebar.getChildren())[index];
  const item = async (index = 0) => workbench.sidebar.getTreeItem(await taskNode(index));

  console.log('Checking that the workbench waits for an agent');
  // VS Code reports a Windows drive letter in lower case.
  const root = workbench.store.folder;
  assert.equal(root.toLowerCase(), fixture.root.toLowerCase());
  assert.equal(workbench.state().ready, false, 'without a configured agent the workbench is not available');
  assert.deepEqual(await workbench.sidebar.getChildren(), []);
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
  // Rendering again must not repeat a notification the user has already seen.
  workbench.render();
  assert.deepEqual(alerts.map((row) => row[0]).slice(1), []);

  console.log('Checking the ACP connection');
  await configure({ fixture: { label: 'Test agent', command: fixture.node, args: [fixture.agent, fixture.journal, 'workbench'] } });
  await eventually(() => workbench.state().ready, 'the workbench ACP connection');
  assert.deepEqual(agentRows().slice(0, 2), [
    ['connect', 'Test agent · Connected'],
    ['disconnect', undefined],
  ]);
  assert.equal(alerts.length, 1, 'a successful connection is silent');

  console.log('Checking that creating a task starts execution immediately and reaches review');
  workbench.ask = async () => '  Rename the greeting  ';
  await vscode.commands.executeCommand('warden.createTask');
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
  assert.deepEqual(
    agentRows().find(([action]) => action === 'processes'),
    ['processes', '2 running'],
  );

  console.log('Checking review and rejection');
  assert.equal(await read(readme), 'Baseline\n', 'a submission changes nothing until accepted');
  assert.equal((await item()).contextValue, 'wardenTask:open:review');
  assert.equal((await item()).command, undefined, 'task rows open no chat panel');
  assert.match((await item()).tooltip, /Change the greeting/, 'the task tooltip shows the submission summary');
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
  await eventually(() => submits().then((rows) => rows.some((row) => row.includes('Say Hello instead'))), 'the rejection feedback to reach the agent');
  await eventually(() => workbench.state().reviewing.includes(task.id), 'the resubmission after rejection');
  assert.equal(await read(readme), 'Baseline\n');
  assert.equal(await exists(added), false);

  console.log('Checking acceptance after the user changed a file');
  await fs.writeFile(readme, 'Changed by the user\n');
  const notices = (await workbench.sidebar.getChildren(await taskNode())).filter((row) => row.kind === 'notice');
  assert.match(notices[0]?.message ?? '', /^Edit #1 cannot be applied/);
  await vscode.commands.executeCommand('warden.acceptEdits', await taskNode());
  await eventually(() => submits().then((rows) => rows.some((row) => row.includes('Edit #1 cannot be applied'))), 'the stale edit notice to reach the agent');
  assert.equal(await read(readme), 'Changed by the user\n', 'a list with one unmatched edit applies nothing');
  assert.equal(await exists(added), false);
  assert.equal(workbench.tasks[0].status, 'open');
  await eventually(() => workbench.state().reviewing.includes(task.id), 'the repaired third submission');

  console.log('Checking that an unsaved editor blocks acceptance');
  const editor = await vscode.window.showTextDocument(vscode.Uri.file(readme));
  await editor.edit((edit) => edit.insert(new vscode.Position(0, 0), 'Unsaved '));
  await vscode.commands.executeCommand('warden.acceptEdits', await taskNode());
  assert.match(workbench.state().errors.find((error) => error.scope === `task:${task.id}`)?.message ?? '', /Save or revert README\.md/);
  assert(workbench.state().reviewing.includes(task.id), 'a refused acceptance leaves the submission waiting');
  await vscode.commands.executeCommand('workbench.action.files.revert');

  console.log('Checking acceptance and automatic session cleanup');
  await vscode.commands.executeCommand('warden.acceptEdits', await taskNode());
  await eventually(() => workbench.tasks[0]?.status === 'applied', 'the task to finish');
  await eventually(() => agentRows().find(([action]) => action === 'processes')?.[1] === '1 running', 'the task agent process to exit after acceptance');
  assert.equal(await read(readme), 'Proposed\n');
  assert.equal(await read(added), 'New\n');
  assert.equal((await item()).contextValue, 'wardenTask:applied');
  assert.equal(workbench.status.text.includes('to review') && workbench.state().reviewing.length > 0, false);

  console.log('Checking Stop Task during setup and during a running turn, plus no-submission termination');
  workbench.ask = async () => 'Hold task';
  await vscode.commands.executeCommand('warden.createTask');
  const earlyStopTask = workbench.tasks.at(-1);
  await vscode.commands.executeCommand('warden.stopTask', await taskNode(1));
  await eventually(() => !workbench.state().running.includes(earlyStopTask.id), 'the early-stopped task to end');
  assert.equal((await item(1)).description, 'Stopped');
  workbench.confirm = async () => true;
  await vscode.commands.executeCommand('warden.deleteTask', await taskNode(1));

  workbench.ask = async () => 'Hold task';
  await vscode.commands.executeCommand('warden.createTask');
  const heldTask = workbench.tasks.at(-1);
  await eventually(
    () => workbench.state().running.includes(heldTask.id) && agentRows().find(([action]) => action === 'processes')?.[1] === '2 running',
    'the held task agent process to be running',
  );
  assert.equal((await item(1)).contextValue, 'wardenTask:open:running');
  await vscode.commands.executeCommand('warden.stopTask', await taskNode(1));
  await eventually(() => !workbench.state().running.includes(heldTask.id), 'the stopped task to end');
  assert.equal((await item(1)).description, 'Stopped');
  assert.equal(agentRows().find(([action]) => action === 'processes')?.[1], '1 running');
  await vscode.commands.executeCommand('warden.deleteTask', await taskNode(1));

  workbench.ask = async () => 'Talk without submitting';
  await vscode.commands.executeCommand('warden.createTask');
  const unsubmittedTask = workbench.tasks.at(-1);
  await eventually(() => workbench.state().activity[unsubmittedTask.id] === 'No Submission', 'the unsubmitted turn to finish');
  assert.equal((await item(1)).description, 'No Submission');
  assert.match((await item(1)).tooltip, /Please clarify which file to change\./);
  assert.equal(agentRows().find(([action]) => action === 'processes')?.[1], '1 running');
  await vscode.commands.executeCommand('warden.deleteTask', await taskNode(1));

  console.log('Checking ordering and deletion of a running task');
  workbench.ask = async () => 'Second task';
  await vscode.commands.executeCommand('warden.createTask');
  const second = workbench.tasks[1];
  await eventually(() => workbench.state().running.includes(second.id), 'the second task to start');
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
    'deleting a task ends and removes its run',
  );
  assert.equal(await read(readme), 'Proposed\n', 'deleting a task leaves the user files alone');

  console.log('Checking that clicking Implement with Warden on a TODO starts execution immediately');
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
  await eventually(() => workbench.state().reviewing.includes(todoTask.id), 'the TODO task to submit edits automatically');
  assert.equal(await read(source), 'const TODO = 1;\n// TODO: greet by name\n', 'submitting changes no file before acceptance');
  await vscode.commands.executeCommand('warden.acceptEdits', await taskNode(1));
  await eventually(() => workbench.tasks.find((row) => row.id === todoTask.id)?.status === 'applied', 'the TODO task to apply');
  assert.match(await read(source), /export const greet/);
  // A lens that outlived its comment must not create a task for whatever now sits on that line.
  await fs.writeFile(source, 'const TODO = 1;\n');
  await eventually(() => vscode.workspace.openTextDocument(source).then((row) => row.getText() === 'const TODO = 1;\n'), 'the reloaded file');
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
  const branchFile = path.join(fixture.root, 'notes', 'branch.txt');
  assert.equal(branchTask.branch, 'main', 'a task records the branch it was created on');
  await eventually(() => workbench.state().reviewing.includes(branchTask.id), 'the branch submission');
  assert.deepEqual(await rows(), ['Rename the greeting', 'greet by name', 'Branch task'], 'tasks of no branch stay beside the current branch');
  await checkout('feature');
  await eventually(() => workbench.state().branch === 'feature', 'the checkout to be noticed without a command');
  assert.deepEqual(await rows(), ['Rename the greeting', 'greet by name', 'branch:main']);
  const group = (await workbench.sidebar.getChildren()).at(-1);
  assert.deepEqual(await rows(group), ['Branch task']);
  const branchNode = (await workbench.sidebar.getChildren(group))[0];
  assert.equal(workbench.sidebar.getTreeItem(branchNode).contextValue, 'wardenTask:open:elsewhere');
  await vscode.commands.executeCommand('warden.acceptEdits', branchNode);
  assert.match(workbench.state().errors.find((row) => row.scope === `task:${branchTask.id}`)?.message ?? '', /^Check out main to continue/);
  assert.equal(await exists(branchFile), false, 'accepting from another branch writes nothing');
  assert(workbench.conversations.review(root, branchTask.id), 'the submission keeps waiting');
  await vscode.commands.executeCommand('warden.moveTaskToBranch', branchNode);
  assert.equal(workbench.tasks.at(-1).branch, 'feature');
  assert.deepEqual(await rows(), ['Rename the greeting', 'greet by name', 'Branch task']);
  await eventually(() => workbench.state().reviewing.includes(branchTask.id), 'the submission to appear on the moved branch');
  await checkout('other');
  await eventually(() => !workbench.state().reviewing.includes(branchTask.id), 'the submission to leave the review list');
  await checkout('feature');
  await eventually(() => workbench.state().reviewing.includes(branchTask.id), 'the submission to return on its branch');
  await vscode.commands.executeCommand('warden.acceptEdits', (await workbench.sidebar.getChildren()).at(-1));
  await eventually(() => workbench.tasks.at(-1).status === 'applied', 'the branch task to finish');
  assert.equal(await read(branchFile), 'Branch\n');
};
