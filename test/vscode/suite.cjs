const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const vscode = require('vscode');
const { openWork } = require('./work-folder.cjs');
const { execFileSync } = require('node:child_process');
const { checkChats } = require('./chat.cjs');
const { checkTaskDeletion } = require('./deletion.cjs');
const { checkBranches } = require('./branches.cjs');
const { checkSettings } = require('./settings.cjs');
const { checkSidebar } = require('./sidebar.cjs');
const { checkPreviewLineEndings, checkPreviewActions, checkWorkFolderEntry } = require('./preview.cjs');
const { checkRepositoryLoading } = require('./repository.cjs');
const { checkAgentSetup, checkAgentPresets, verifyAgent } = require('./agent-setup.cjs');
// Git may materialize preview text with CRLF under the user's Windows configuration.
const textLines = (text) => text.replace(/\r\n/g, '\n');
const eventually = async (condition, timeout = 10_000) => {
  const deadline = Date.now() + timeout;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for extension state');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

exports.run = async () => {
  const fixture = JSON.parse(await fs.readFile(process.env.WARDEN_VSCODE_FIXTURE, 'utf8'));
  const extension = vscode.extensions.getExtension('xbghc.warden');
  assert(extension, 'extension is installed');
  const workbench = await extension.activate();
  try {
    assert.equal(workbench.backend?.store.file, fixture.state, 'fixture setup and extension activation must use the same canonical state path');
    await verifyAgent(workbench, fixture);
    await checkTaskDeletion(workbench, extension, fixture, eventually);
    console.log('Checking repository loading');
    await checkRepositoryLoading(workbench, extension, fixture, eventually);
    await openWork(workbench, fixture.unconfigured);
    assert.equal(workbench.model('workspaces').workflow.workflow, null, 'opening a repository does not choose its requirement branch');
    assert.deepEqual(await workbench.getChildren(), [], 'unconfigured repositories show setup instead of operational navigation');
    console.log('Checking agent setup before branch selection');
    await checkAgentSetup(workbench, extension, fixture, eventually);
    for (const surface of ['workspaces', 'rebase']) {
      const model = workbench.model(surface);
      assert.equal(model.repository, fixture.unconfigured);
      assert.equal(model.workflow.workflow, null, 'directly opened workflow pages receive setup state');
    }
    console.log('Checking agent configuration presets');
    await checkAgentPresets(workbench, fixture, eventually);
    await verifyAgent(workbench, fixture);
    await vscode.commands.executeCommand('warden.configureScripts');
    await eventually(() => workbench.settings.view.visible);
    assert.equal(workbench.views.panels.has('settings'), false);
    await checkSettings(workbench, extension, fixture, eventually);
    assert.equal(workbench.views.displaysError('preview'), false, 'errors for hidden pages still need native notification');
    assert.equal(workbench.views.displaysError('task:another-task'), false);
    await assert.rejects(workbench.views.show('preview'), /Unknown view/, 'Preview has no editor page');
    const settings = vscode.workspace.getConfiguration('warden');
    assert.equal(workbench.model('workspaces').hasPreviewCommand, false);
    await settings.update('previewCommand', 'echo preview', vscode.ConfigurationTarget.Global);
    assert.equal(workbench.model('workspaces').hasPreviewCommand, true);
    await settings.update('previewCommand', undefined, vscode.ConfigurationTarget.Global);
    assert.equal(workbench.model('workspaces').hasPreviewCommand, false);
    await workbench.backend.execute('workflow.configure', { branch: 'main' });
    await workbench.refresh();
    assert.deepEqual(
      (await workbench.getChildren()).map((node) => node.kind),
      [],
      'a configured branch without tasks has no navigation groups',
    );
    console.log('Checking agent setup in the workbench');
    await checkAgentSetup(workbench, extension, fixture, eventually);
    await checkPreviewLineEndings(workbench, fixture.unconfigured, eventually);
    console.log('Checking preview actions and recovery');
    await checkPreviewActions(workbench, extension, eventually);
    console.log('Checking branch following');
    await checkBranches(workbench, fixture.unconfigured, eventually);
    console.log('Checking native task sidebar');
    await checkSidebar(workbench, extension, fixture.unconfigured, eventually);
    await openWork(workbench, fixture.root);
    assert.equal(workbench.backend.store.file, fixture.state);
    console.log('Checking work folder entry and commit');
    await checkWorkFolderEntry(workbench, eventually);
    const tasks = await workbench.getChildren();
    assert.equal(tasks.length, 1);
    const attention = workbench.workspaceRow({
      ...tasks[0].task,
      agent: 'fixture-agent',
      status: 'integrating',
      integration: { error: 'Fixture commit failure' },
      workspaceHook: { status: 'failed' },
    });
    assert.equal(attention.description, 'Commit Failed · Setup Failed', 'task rows prioritize problems and show at most two facts');
    assert(attention.tooltip.includes('Pending Commit') && attention.tooltip.includes('fixture-agent'), 'secondary context remains in the tooltip');
    const checked = workbench.checks;
    for (const status of ['ready', 'conflict']) {
      workbench.checks = { checks: [{ changeId: tasks[0].task.id, status, message: 'Fixture sync check' }] };
      const item = workbench.workspaceRow(tasks[0].task);
      assert.equal(workbench.model('workspaces').checks.checks[0].status, status, 'workspace actions receive synchronization conditions');
      assert(!item.description.includes('rebase'), 'sync conditions do not add a text row');
      assert(item.tooltip.includes('Fixture sync check'));
    }
    workbench.checks = checked;
    await workbench.showRebase(tasks[0]);
    assert.deepEqual(workbench.model('rebase').rebaseSelection.taskIds, [tasks[0].task.id]);
    await workbench.showRebase();
    assert.deepEqual(workbench.model('rebase').rebaseSelection.taskIds, [], 'batch sync does not inherit the last single-task selection');
    await vscode.commands.executeCommand('warden.connect', tasks[0]);
    const state = () => fs.readFile(fixture.state, 'utf8').then(JSON.parse);
    let preview = (await state()).connectionPreview;
    assert.notEqual(preview.worktree, fixture.root);
    const commonGit = async (cwd) =>
      fs.realpath(path.resolve(cwd, execFileSync('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim()));
    const taskGit = await commonGit(tasks[0].task.worktree);
    assert.equal(taskGit, await fs.realpath(path.join(tasks[0].task.worktree, '.git')), 'tasks are independent clones with their own Git directory');
    assert.notEqual(await commonGit(preview.worktree), taskGit, 'task clones keep their own repository');
    assert.equal(await commonGit(preview.worktree), await commonGit(fixture.root), 'the work folder is a linked worktree of primary');
    assert.equal(textLines(await fs.readFile(path.join(preview.worktree, 'agent.txt'), 'utf8')), 'Agent addition\n');
    await assert.rejects(fs.access(path.join(fixture.root, 'agent.txt')));
    await workbench.rememberExpansion(tasks[0], false);
    await openWork(workbench, fixture.root);
    assert.equal(workbench.workspaceRow(tasks[0].task).expanded, false, 'collapsed state survives reopening the repository');
    const files = await workbench.getChildren(tasks[0]);
    assert.equal(files.length, 1);
    await vscode.commands.executeCommand('warden.openDiff', files[0]);
    const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs);
    const diff = tabs.find((tab) => tab.input instanceof vscode.TabInputTextDiff);
    assert(diff, 'native diff tab is open');
    assert.equal(diff.input.original.scheme, 'warden-review');
    assert.equal(diff.input.modified.scheme, 'warden-review');
    const doc = await vscode.workspace.openTextDocument(diff.input.modified);
    const originalText = doc.getText();
    assert.equal(textLines(originalText), 'Agent addition\n');
    await workbench.rememberExpansion(tasks[0], false);
    await workbench.handleAction({ type: 'task.message', taskId: tasks[0].task.id, message: 'Keep this draft' }, workbench.session);
    await workbench.selectTask(tasks[0]);
    assert.equal(workbench.conversations.sidebarEntry?.binding.taskId, tasks[0].task.id, 'selecting a task opens its Task Chat');
    await eventually(() => workbench.conversations.sidebarEntry?.session.snapshot().status === 'connected');
    assert.equal(workbench.workspaceRow(tasks[0].task).expanded, false, 'selecting a task does not reopen its changed files');
    assert(
      vscode.window.tabGroups.all.flatMap((group) => group.tabs).some((tab) => tab === diff),
      'selecting the task retains the existing native diff',
    );
    assert.equal(workbench.model('workspaces').message, 'Keep this draft');
    await workbench.conversations.forgetTask(fixture.root, tasks[0].task.id);
    // Rebase is the only Workbench editor panel; tasks never open one.
    const taskPanelOpen = () => [...workbench.views.panels.keys()].some((surface) => surface !== 'rebase');
    assert.equal(taskPanelOpen(), false, 'task controls stay out of the editor area');
    await workbench.handleAction({ type: 'task.history', taskId: tasks[0].task.id }, workbench.session);
    assert.equal(workbench.model('workspaces').task.id, tasks[0].task.id, 'delivery records keep the selected task context');
    assert.equal(taskPanelOpen(), false);
    await vscode.commands.executeCommand('type', { text: 'Forbidden' });
    assert.equal(doc.getText(), originalText, 'native typing cannot edit review content');
    await assert.rejects(vscode.workspace.fs.writeFile(doc.uri, Buffer.from('Forbidden')), 'review documents cannot be saved');
    assert.equal((await vscode.commands.getCommands(true)).includes('warden.markViewed'), false);
    assert.equal('viewed' in files[0].file, false);
    const workspace = tasks[0].task.worktree;
    const git = (...args) => execFileSync('git', ['-C', workspace, ...args], { encoding: 'utf8' }).trim();
    git('add', 'agent.txt');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Reviewed version');
    await assert.rejects(workbench.deliver(tasks[0]), /Reopen/, 'a new source commit invalidates the reviewed snapshot');
    await workbench.refresh();
    let currentFiles = await workbench.getChildren(tasks[0]);
    await workbench.openDiff(currentFiles[0]);
    const pinned = vscode.window.tabGroups.all.flatMap((group) => group.tabs).find((tab) => tab.input instanceof vscode.TabInputTextDiff);
    const pinnedDoc = await vscode.workspace.openTextDocument(pinned.input.modified);
    const pinnedText = pinnedDoc.getText();
    const pinnedContent = await workbench.documents.provideTextDocumentContent(pinnedDoc.uri);
    assert.equal(textLines(pinnedText), 'Agent addition\n');
    const cancelledInput = workbench.promptDelivery(tasks[0]);
    await eventually(() => !!workbench.commitInput);
    assert.match(workbench.commitInput.title, /Commit to main/);
    workbench.commitInput.value = 'Cancelled commit draft';
    workbench.commitInput.hide();
    await cancelledInput;
    assert.equal(workbench.model('workspaces').message, 'Cancelled commit draft', 'cancelling the native input retains its draft');
    assert.equal((await state()).workflow.changes[0].integration, undefined, 'cancelling never stages primary');
    const staleInput = workbench.promptDelivery(tasks[0]);
    await eventually(() => !!workbench.commitInput);
    assert.equal(workbench.commitInput.value, 'Cancelled commit draft');
    await fs.writeFile(path.join(workspace, 'later.txt'), 'Unreviewed addition\n');
    await workbench.refresh();
    assert.equal(pinnedDoc.getText(), pinnedText, 'open documents stay immutable');
    await eventually(async () => {
      if (!workbench.commitInput) return true;
      await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
      return !workbench.commitInput;
    });
    await staleInput;
    assert.match(workbench.errors.get(`task:${tasks[0].task.id}`).message, /The review changed while typing/);
    await assert.rejects(workbench.deliver(tasks[0]), /Reopen/, 'background refresh cannot authorize a newer source');
    assert.equal((await state()).workflow.changes[0].integration, undefined, 'stale delivery never stages primary');
    currentFiles = await workbench.getChildren(tasks[0]);
    await workbench.openDiff(currentFiles.find((file) => file.file.path === 'later.txt'));
    assert(
      !vscode.window.tabGroups.all
        .flatMap((group) => group.tabs)
        .some((tab) => tab.input instanceof vscode.TabInputTextDiff && tab.input.modified.toString() === pinned.input.modified.toString()),
      'opening a newer version closes older task comparisons',
    );
    assert.equal(workbench.reviews.get(tasks[0].task.id).sourceHead, git('rev-parse', 'HEAD'));
    execFileSync('git', [
      '-C',
      fixture.root,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '--allow-empty',
      '-qm',
      'Primary advanced',
    ]);
    await assert.rejects(workbench.deliver(tasks[0]), /Reopen/, 'a changed primary baseline also needs renewed review');
    // A background composition can own the repository lock longer than the command's
    // wait budget. A reported refusal does not mean the requested version was published.
    const primaryGit = (...args) => execFileSync('git', ['-C', fixture.root, ...args], { encoding: 'utf8' }).trim();
    // The same background composition can outlast this test's own wait for the lock, so only the
    // acquisition is repeated; a refusal raised by the body is a real failure.
    const lockDeadline = Date.now() + 60_000;
    for (;;) {
      let held = false;
      try {
        await workbench.backend.store.withRepositoryLock(async () => {
          held = true;
          // Only commits on the base branch reach the work folder; primary's files are not an input.
          await fs.writeFile(path.join(fixture.root, 'human.txt'), 'Human code\n');
          primaryGit('add', 'human.txt');
          primaryGit('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Human development');
          assert.equal(await vscode.commands.executeCommand('warden.refreshPreview'), undefined);
          assert.equal(workbench.errors.get('repository')?.code, 'operation_locked');
        });
        break;
      } catch (error) {
        if (held || error?.code !== 'operation_locked' || Date.now() > lockDeadline) throw error;
      }
    }
    const refreshDeadline = Date.now() + 60_000;
    for (;;) {
      preview = await vscode.commands.executeCommand('warden.refreshPreview');
      if (preview) break;
      const error = workbench.errors.get('repository');
      assert.equal(error?.code, 'operation_locked', JSON.stringify(error));
      assert(Date.now() < refreshDeadline, 'Preview sync remained blocked by another operation');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(preview.syncStatus, 'synced', JSON.stringify(preview));
    assert.equal(textLines(await fs.readFile(path.join(preview.worktree, 'human.txt'), 'utf8')), 'Human code\n');
    await vscode.commands.executeCommand('warden.setup');
    assert.equal((await state()).connectionPreview.setup.status, 'succeeded');
    await vscode.commands.executeCommand('warden.connect', tasks[0]);
    assert.equal((await state()).connectionPreview.connectedIds.length, 0);
    assert.equal(await fs.readFile(path.join(fixture.root, 'human.txt'), 'utf8'), 'Human code\n');
    // The packaged host must preserve normal hooks and recover its exact staged version.
    await workbench.refresh();
    currentFiles = await workbench.getChildren(tasks[0]);
    await workbench.openDiff(currentFiles[0]);
    const hook = path.join(fixture.root, '.git', 'hooks', 'commit-msg');
    await fs.writeFile(hook, '#!/bin/sh\necho blocked-by-hook >&2\nexit 1\n');
    await fs.chmod(hook, 0o755);
    await assert.rejects(workbench.deliver(tasks[0], 'Reviewed delivery'), /blocked-by-hook/);
    assert.equal((await state()).workflow.changes[0].integration.prepared, true);
    await fs.unlink(hook);
    await workbench.refresh();
    currentFiles = await workbench.getChildren(tasks[0]);
    await workbench.openDiff(currentFiles[0]);
    const submittedInput = workbench.promptDelivery(tasks[0]);
    await eventually(() => !!workbench.commitInput);
    workbench.commitInput.value = 'Reviewed delivery\n\nKeep normal commit hooks';
    await eventually(async () => {
      if (!workbench.commitInput) return true;
      await vscode.commands.executeCommand('workbench.action.acceptSelectedQuickOpenItem');
      return !workbench.commitInput;
    });
    await submittedInput;
    assert.equal(
      primaryGit('log', '-1', '--format=%B'),
      'Reviewed delivery\n\nKeep normal commit hooks',
      `native commit completes: ${JSON.stringify([...workbench.errors.values()])}`,
    );
    const deliveredTask = (await state()).workflow.changes[0];
    assert(
      deliveredTask.deliveries?.length,
      `delivery bookkeeping is durable: ${JSON.stringify({ task: deliveredTask, errors: [...workbench.errors.values()] })}`,
    );
    const accepted = deliveredTask.deliveries[0];
    assert(accepted.id && accepted.commit, 'delivery is durable');
    assert.equal((await state()).workflow.changes[0].worktree, workspace);
    assert.equal(git('status', '--porcelain'), '?? later.txt', 'delivery preserves uncommitted task files');
    assert.equal(textLines(await fs.readFile(path.join(fixture.root, 'later.txt'), 'utf8')), 'Unreviewed addition\n');
    await fs.writeFile(path.join(workspace, 'later.txt'), 'Second saved increment\n');
    await workbench.refresh();
    const secondFiles = await workbench.getChildren(tasks[0]);
    assert.deepEqual(
      secondFiles.map((node) => node.file.path),
      ['later.txt'],
      'the next review excludes previously delivered content',
    );
    await workbench.openDiff(secondFiles[0]);
    await workbench.deliver(tasks[0], 'Second saved increment');
    assert.equal(primaryGit('diff', '--name-only', 'HEAD^', 'HEAD'), 'later.txt');
    assert.equal((await state()).workflow.changes[0].deliveries.length, 2);

    await workbench.refresh();
    const session = workbench.session;
    const count = (await state()).workflow.changes.length;
    const previousTask = workbench.model('workspaces').task.id;
    const createPrompt = workbench.createTask();
    await eventually(() => !!workbench.taskInput);
    workbench.taskInput.value = 'Cancelled native draft';
    await assert.rejects(workbench.handleAction({ type: 'task.cancelCreate' }, 'old-session'), /The repository or base branch changed/);
    workbench.taskInput.hide();
    await createPrompt;
    assert.equal(workbench.taskInput, undefined);
    assert.equal(workbench.model('workspaces').task.id, previousTask, 'cancel preserves the prior task selection');
    assert.equal((await state()).workflow.changes.length, count, 'cancel never creates a task');
    await assert.rejects(workbench.handleAction({ type: 'task.create', title: 'Wrong repository' }, 'old-session'), /The repository or base branch changed/);
    assert.equal((await state()).workflow.changes.length, count);
    // Hold a real pre-mutation read until creation commits; it must not hide the newly saved task.
    await workbench.reading;
    const engine = workbench.backend;
    const execute = engine.execute;
    let releaseRead;
    let capturedRead;
    const heldRead = new Promise((resolve) => {
      releaseRead = resolve;
    });
    const captured = new Promise((resolve) => {
      capturedRead = resolve;
    });
    let releaseCreate;
    let creationStarted = false;
    const heldCreate = new Promise((resolve) => {
      releaseCreate = resolve;
    });
    let hold = true;
    let createdTaskId;
    engine.execute = async (command, request) => {
      if (command === 'task.create') {
        creationStarted = true;
        await heldCreate;
      }
      try {
        const result = await execute.call(engine, command, request);
        if (command === 'repository.get' && hold) {
          hold = false;
          capturedRead();
          await heldRead;
        }
        return result;
      } finally {
        if (command === 'task.create') releaseRead();
      }
    };
    try {
      const reading = workbench.refresh();
      await captured;
      const creating = workbench.handleAction({ type: 'task.create', title: 'Fresh workspace' }, session);
      await eventually(() => creationStarted);
      await workbench.handleAction({ type: 'task.cancelCreate' }, session);
      assert.equal(workbench.model('workspaces').task.id, previousTask, 'pending creation keeps the prior task selection');
      assert(workbench.model('workspaces').busy, 'creation stays visibly in progress');
      releaseCreate();
      createdTaskId = await creating;
      await reading;
    } finally {
      releaseCreate();
      releaseRead();
      engine.execute = execute;
    }
    const newTask = (await state()).workflow.changes.at(-1);
    assert.equal(createdTaskId, newTask.id, 'successful creation returns its task directly to the native input');
    assert.equal(newTask.title, 'Fresh workspace');
    assert(newTask.worktree, 'task creation includes automatic workspace allocation');
    await workbench.handleAction({ type: 'task.brief', taskId: newTask.id }, session);
    const brief = await vscode.env.clipboard.readText();
    assert(brief.startsWith('# Fresh workspace\n\n') && brief.includes(newTask.worktree), 'Copy Task Brief carries the title and workspace');
    assert.notEqual((await state()).workflow.changes.at(-1).worktree, workspace);

    assert.equal((await state()).workflow.changes[0].deliveries[0].id, accepted.id, 'existing delivery records remain available');
    workbench.documents.contents.clear();
    assert.equal(await workbench.documents.provideTextDocumentContent(pinnedDoc.uri), pinnedContent, 'saved native snapshots survive memory eviction');
    await openWork(workbench, fixture.root);
    assert.notEqual(workbench.session, session, 'reopening the repository creates a new session');
    await assert.rejects(workbench.handleAction({ type: 'task.create', title: 'Stale view' }, session), /The repository or base branch changed/);
    assert.equal((await state()).workflow.changes.length, count + 1);

    // A pure executable-bit change has identical text on both sides of the native diff.
    await fs.chmod(path.join(workspace, 'README.md'), 0o755);
    git('update-index', '--chmod=+x', 'README.md');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Make README executable');
    await workbench.refresh();
    const modeFile = (await workbench.getChildren(tasks[0])).find((row) => row.file.path === 'README.md');
    assert(modeFile, 'a mode-only change remains in the review inventory');
    assert.equal(modeFile.file.additions + modeFile.file.deletions, 0);
    assert.equal(modeFile.file.oldMode, '100644');
    assert.equal(modeFile.file.newMode, '100755');
    assert(workbench.model('workspaces').workspaces[0].files.some((file) => file.path === 'README.md' && file.newMode === '100755'));
    await workbench.openDiff(modeFile);
    const modeDiff = vscode.window.tabGroups.all.flatMap((group) => group.tabs).find((tab) => tab.label.includes('100644 → 100755'));
    assert(modeDiff?.input instanceof vscode.TabInputTextDiff, 'the native diff title exposes the mode-only change');
    const modeBefore = await vscode.workspace.openTextDocument(modeDiff.input.original);
    const modeAfter = await vscode.workspace.openTextDocument(modeDiff.input.modified);
    assert.equal(modeBefore.getText(), modeAfter.getText(), 'mode metadata does not alter the immutable source snapshots');

    // Index a symlink without requiring the OS account to have symlink creation privileges.
    git('config', 'core.symlinks', 'false');
    await fs.writeFile(path.join(workspace, 'README.md'), 'agent.txt');
    git('add', 'README.md');
    const linkBlob = git('rev-parse', ':README.md');
    git('update-index', '--cacheinfo', `120000,${linkBlob},README.md`);
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'Replace README with a symlink');
    await workbench.refresh();
    const typeFiles = await workbench.getChildren(tasks[0]);
    const typeChanges = typeFiles.filter((row) => row.file.path === 'README.md');
    assert.equal(typeChanges.length, 1, 'a file-type change has one workspace file entry');
    assert.equal(new Set(typeFiles.map((row) => row.file.path)).size, typeFiles.length);
    assert.equal(typeChanges[0].file.oldMode, '100644');
    assert.equal(typeChanges[0].file.newMode, '120000');
    assert.match(String(workbench.sidebar.getTreeItem(typeChanges[0]).description), /File mode 100644 → 120000/);
    await workbench.openDiff(typeChanges[0]);
    const typeDiff = vscode.window.tabGroups.all.flatMap((group) => group.tabs).find((tab) => tab.label.includes('100644 → 120000'));
    assert(typeDiff?.input instanceof vscode.TabInputTextDiff, 'the native diff shows the complete file-type transition');
    assert.equal((await vscode.workspace.openTextDocument(typeDiff.input.modified)).getText(), 'agent.txt');

    // An added file has a mode on one side only. That is not a change of mode, in the row or the title.
    await fs.writeFile(path.join(workspace, 'mode-added.txt'), 'Added\n');
    await workbench.refresh();
    const addedFile = (await workbench.getChildren(tasks[0])).find((row) => row.file.path === 'mode-added.txt');
    assert(addedFile && !addedFile.file.oldMode && addedFile.file.newMode, 'Git reports only the new mode of an added file');
    const addedItem = workbench.sidebar.getTreeItem(addedFile);
    assert.doesNotMatch(String(addedItem.description), /File mode/, 'an added file is not described as a mode change');
    assert.doesNotMatch(String(addedItem.tooltip), /File mode/);
    await workbench.openDiff(addedFile);
    const addedDiff = vscode.window.tabGroups.all.flatMap((group) => group.tabs).find((tab) => tab.label.includes('mode-added.txt'));
    assert(addedDiff?.input instanceof vscode.TabInputTextDiff, 'the added file opens as a native diff');
    assert.doesNotMatch(addedDiff.label, /File mode/, 'the diff title of an added file names no mode change');
    await fs.rm(path.join(workspace, 'mode-added.txt'));
    await workbench.refresh();

    await checkChats(workbench, extension, fixture, eventually);
    console.log(
      'Packaged extension passed: branch following and restoration, native readonly review, version guards, preview/setup, normal hooks, recovery, multiline delivery, fresh workspaces and task-bound ACP commands, permissions, cancellation and automatic resume',
    );
  } finally {
    await workbench.close();
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  }
};
