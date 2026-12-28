import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';

// A real subprocess with no model or credentials. Its own tools edit only its cwd;
// Warden is responsible for the ACP session, not these filesystem operations.
const [journal, mode = 'normal'] = process.argv.slice(2);
const pending = new Map();
let sequence = 0;
let sessionId;
let turn;
let authenticated = mode === 'auth-external' && existsSync(`${journal}.auth`);
let mcpServers = [];
let delayedConfig;
let model = 'fast';
let thinking = false;
const customEffort = mode.startsWith('controls-effort');
let effort = customEffort ? 'auto' : 'medium';
let agentMode = 'code';
const controlsMode = mode.startsWith('controls');
const legacyMode = mode.startsWith('legacy-mode');
const modes = {
  currentModeId: 'ask',
  availableModes: [
    { id: 'ask', name: '询问' },
    { id: 'code', name: '编码' },
  ],
};
const configOptions = () => [
  {
    id: mode === 'controls-model-alias' ? 'provider/model' : 'model',
    name: '模型',
    ...(mode === 'controls-uncategorized' ? {} : { category: 'model' }),
    type: 'select',
    currentValue: model,
    options:
      mode === 'controls-grouped'
        ? [
            {
              group: 'recommended',
              name: '推荐',
              options: [
                { value: 'fast', name: '快速' },
                { value: 'deep', name: '深入' },
              ],
            },
          ]
        : [
            { value: 'fast', name: '快速' },
            { value: 'deep', name: '深入' },
          ],
  },
  { id: 'thinking', name: '显示思考', type: 'boolean', currentValue: thinking },
  ...(customEffort
    ? [
        {
          id: 'thinking-budget',
          name: 'Thinking budget',
          ...(mode === 'controls-effort-uncategorized' ? {} : { category: 'thought_level' }),
          type: 'select',
          currentValue: effort,
          options: (model === 'deep' ? ['disabled', 'max'] : ['auto', '1024', '8192']).map((value) => ({ value, name: value })),
        },
      ]
    : []),
  ...(mode === 'controls-composer'
    ? [
        {
          id: 'effort',
          name: 'Effort',
          category: 'thought_level',
          type: 'select',
          currentValue: effort,
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
          ],
        },
        {
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          type: 'select',
          currentValue: agentMode,
          options: [
            { value: 'ask', name: 'Ask' },
            { value: 'code', name: 'Code' },
          ],
        },
      ]
    : []),
];
const requiresAuth = mode === 'auth' || mode === 'auth-external';
const write = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const batch = (...messages) => process.stdout.write(`${messages.map((message) => JSON.stringify({ jsonrpc: '2.0', ...message })).join('\n')}\n`);
const result = (id, value) => write({ id, result: value });
const error = (id, code, message, data) => write({ id, error: { code, message, data } });
const notify = (update, target = sessionId) => write({ method: 'session/update', params: { sessionId: target, update } });
const update = (role, text, target = sessionId) =>
  write({ method: 'session/update', params: { sessionId: target, update: { sessionUpdate: `${role}_message_chunk`, content: { type: 'text', text } } } });
const request = (method, params) => {
  const id = `agent-${++sequence}`;
  const promise = new Promise((resolve) => pending.set(id, resolve));
  write({ id, method, params });
  return promise;
};
const answer = (id, text) => {
  update('agent', text.slice(0, 3));
  update('agent', text.slice(3));
  result(id, { stopReason: turn?.cancelled ? 'cancelled' : 'end_turn' });
  turn = undefined;
};

async function openMcp() {
  const server = mcpServers[0];
  const env = Object.fromEntries((server?.env ?? []).map((row) => [row.name, row.value]));
  const child = spawn(server.command, server.args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const reply = JSON.parse(line);
    waiting.get(reply.id)?.(reply);
    waiting.delete(reply.id);
  });
  let next = 0;
  const rpc = (method, params) => {
    const callId = ++next;
    const reply = new Promise((resolve) => waiting.set(callId, resolve));
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: callId, method, params })}\n`);
    return reply;
  };
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const listed = await rpc('tools/list', {});
  return {
    tools: listed.result.tools.map((tool) => tool.name),
    call: (name, args) => rpc('tools/call', { name, arguments: args }),
    close: () => child.kill(),
  };
}

function parsePreloadedEditIds(promptText) {
  const byPath = new Map();
  for (const match of promptText.matchAll(/^#(\d+)\s+([^\s:]+):/gm)) {
    byPath.set(match[2], Number(match[1]));
  }
  return byPath;
}

async function handleWorkbenchPrompt(id, text) {
  if (text === 'Hold task' || text === 'Second task' || text.includes('VARIANT_HOLD')) return;
  if (text === 'Talk without submitting') {
    answer(id, 'Please clarify which file to change.');
    return;
  }
  if (text === 'Submit then crash') {
    const mcp = await openMcp();
    await mcp.call('add_file', { path: 'notes/crashed-after-submit.txt', content: 'Survived\n' });
    await mcp.call('submit', { summary: 'Submitted before agent crash' });
    mcp.close();
    process.exit(19);
  }
  const mcp = await openMcp();
  try {
    if (text.startsWith('[Warden Revision Turn]')) {
      appendFileSync(`${journal}.submits`, `${JSON.stringify(text)}\n`);
      const byPath = parsePreloadedEditIds(text);

      if (text.includes('Original task request:\nPanel order task')) {
        if (text.includes('Grow alpha')) {
          await mcp.call('remove_edit', { id: byPath.get('alpha.txt') });
          await mcp.call('add_file', { path: 'alpha.txt', content: 'alpha\nbeta\n' });
        }
        if (text.includes('Drop deep')) {
          await mcp.call('remove_edit', { id: byPath.get('src/a/deep.txt') });
        }
        await mcp.call('submit', { summary: 'Revised panel order files' });
        answer(id, 'Revised panel order task');
        return;
      }

      if (text.includes('WAIT_FOR_GATE')) {
        writeFileSync(`${journal}.working`, '1');
        const deadline = Date.now() + 15_000;
        while (!existsSync(`${journal}.release`) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        try {
          unlinkSync(`${journal}.release`);
        } catch {}
        try {
          unlinkSync(`${journal}.working`);
        } catch {}
        await mcp.call('submit', { summary: 'Addressed gated comment' });
        answer(id, 'Addressed gated comment');
        return;
      }

      if (text.includes('Original task request:\nMulti-run greeting')) {
        const readmeEditId = byPath.get('README.md') ?? 1;
        await mcp.call('remove_edit', { id: readmeEditId });
        const latest = readFileSync(path.join(process.cwd(), 'README.md'), 'utf8').trim();
        await mcp.call('add_edit', {
          path: 'README.md',
          old_text: latest,
          new_text: text.includes('Add exclamation') ? 'Minimal Greeting!' : 'Revised Greeting',
        });
        await mcp.call('submit', { summary: 'Revised minimal greeting' });
        answer(id, 'Revised multi-run candidate');
        return;
      }

      if (text.includes('Original task request:\nRename the greeting')) {
        if (text.includes('Revise note')) {
          const noteId = byPath.get('notes/new.txt') ?? 2;
          await mcp.call('remove_edit', { id: noteId });
          await mcp.call('add_file', { path: 'notes/new.txt', content: 'Revised note\n' });
        } else if (text.includes('Say Hello instead')) {
          const noteId = byPath.get('notes/new.txt');
          if (noteId && noteId !== 2) {
            await mcp.call('remove_edit', { id: noteId });
            await mcp.call('add_file', { path: 'notes/new.txt', content: 'New\n' });
          }
        }
        if (text.includes('cannot be applied')) {
          const readmeId = byPath.get('README.md') ?? 1;
          const current = readFileSync(path.join(process.cwd(), 'README.md'), 'utf8').trim();
          await mcp.call('remove_edit', { id: readmeId });
          await mcp.call('add_edit', { path: 'README.md', old_text: current, new_text: 'Proposed' });
        }
        const summary = text.includes('cannot be applied')
          ? 'Updated against current file'
          : text.includes('Revise note')
            ? 'Revised note from queued comment'
            : 'Resubmitted after rejection';
        await mcp.call('submit', { summary });
        answer(id, 'Revised greeting changes');
        return;
      }

      if (text.includes('Original task request:\nEdit footer line')) {
        const editId = byPath.get('README.md') ?? 1;
        await mcp.call('remove_edit', { id: editId });
        const lines = readFileSync(path.join(process.cwd(), 'README.md'), 'utf8').trimEnd().split('\n');
        const footerLine = lines.at(-1) ?? '';
        await mcp.call('add_edit', { path: 'README.md', old_text: footerLine, new_text: 'Footer: v2' });
        await mcp.call('submit', { summary: 'Repaired footer line' });
        answer(id, 'Updated footer');
        return;
      }

      if (text.includes('Original task request:\nPlan ')) {
        const planEditId = byPath.get('warden:plan.md') ?? 1;
        await mcp.call('remove_edit', { id: planEditId });
        const latestPlan = (await mcp.call('read_plan', {})).result?.content?.[0]?.text ?? '';
        if (latestPlan.startsWith('No plan exists')) {
          await mcp.call('add_file', {
            path: 'warden:plan.md',
            content: text.includes('Add third step')
              ? '# Release Plan\n\nCoordinate greeting rollout.\n\n## Steps\n- [ ] Update greeting header\n- [ ] Add rollout note\n- [ ] Verify release notes\n'
              : '# Release Plan\n\nCoordinate greeting rollout (revised).\n\n## Steps\n- [ ] Update greeting header\n- [ ] Add rollout note\n',
          });
        } else {
          const lastLine = latestPlan.trimEnd().split('\n').at(-1) ?? '';
          await mcp.call('add_edit', {
            path: 'warden:plan.md',
            old_text: lastLine,
            new_text: `${lastLine}\n- [ ] Follow-up check`,
          });
        }
        await mcp.call('submit', { summary: 'Revised branch release plan' });
        answer(id, 'Updated branch plan');
        return;
      }
    }

    if (text.startsWith('Long verbose prompt:')) {
      writeFileSync(`${journal}.naming-wait`, '1');
      const d1 = Date.now() + 15_000;
      while (!existsSync(`${journal}.do-name`) && Date.now() < d1) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      try {
        unlinkSync(`${journal}.do-name`);
      } catch {}
      try {
        unlinkSync(`${journal}.naming-wait`);
      } catch {}
      await mcp.call('set_title', { title: '  Agent-named greeting update  ' });
      const current = readFileSync(path.join(process.cwd(), 'README.md'), 'utf8').trim();
      await mcp.call('add_edit', { path: 'README.md', old_text: current, new_text: 'Named Greeting' });
      writeFileSync(`${journal}.named-progress`, '1');
      const d2 = Date.now() + 15_000;
      while (!existsSync(`${journal}.do-submit`) && Date.now() < d2) {
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      try {
        unlinkSync(`${journal}.do-submit`);
      } catch {}
      try {
        unlinkSync(`${journal}.named-progress`);
      } catch {}
      // A second set_title tests that a user rename locks the title against later agent overrides.
      await mcp.call('set_title', { title: 'Late ignored agent title' });
      await mcp.call('submit', { summary: 'Named and proposed greeting' });
      answer(id, 'Completed named task');
      return;
    }
    if (text.startsWith('Multi-run greeting')) {
      const minimal = text.includes('VARIANT_MINIMAL');
      const current = readFileSync(path.join(process.cwd(), 'README.md'), 'utf8').trim();
      await mcp.call('add_edit', {
        path: 'README.md',
        old_text: current,
        new_text: minimal ? 'Minimal Greeting' : 'Thorough Greeting',
      });
      if (!minimal) {
        await mcp.call('add_file', { path: 'notes/multi.txt', content: 'Thorough extra note\n' });
      }
      await mcp.call('submit', { summary: minimal ? 'Minimal 1-line greeting' : 'Thorough greeting with note' });
      answer(id, 'Finished multi-run candidate');
      return;
    }
    if (text === 'Panel order task') {
      // Submission order differs from the order of a directory tree, so a front end's file list can be told apart.
      await mcp.call('add_edit', { path: 'zeta.txt', old_text: 'one', new_text: 'uno' });
      await mcp.call('add_file', { path: 'src/b.txt', content: 'b\n' });
      await mcp.call('add_file', { path: 'src/a/deep.txt', content: 'deep\n' });
      await mcp.call('add_file', { path: 'alpha.txt', content: 'alpha\n' });
      await mcp.call('submit', { summary: 'Four files in three directories' });
      answer(id, 'Proposed panel order files');
      return;
    }
    if (text === 'Rename the greeting') {
      await mcp.call('add_edit', { path: 'README.md', old_text: 'Baseline', new_text: 'Proposed' });
      await mcp.call('add_file', { path: 'notes/new.txt', content: 'New\n' });
      const reply = await mcp.call('submit', { summary: 'Change the greeting' });
      appendFileSync(`${journal}.submits`, `${JSON.stringify(reply.result.content[0].text)}\n`);
      answer(id, 'Proposed greeting changes');
      return;
    }
    if (text.startsWith('Propose edits that implement the TODO comment at greet.js:2')) {
      await mcp.call('add_edit', {
        path: 'greet.js',
        old_text: '// TODO: greet by name',
        new_text: 'export const greet = (name) => "Hello, " + name;',
      });
      await mcp.call('submit', { summary: 'Implement greet' });
      answer(id, 'Implemented TODO');
      return;
    }
    if (text === 'Edit footer line') {
      await mcp.call('add_edit', { path: 'README.md', old_text: 'Footer: v1', new_text: 'Footer: v2' });
      await mcp.call('submit', { summary: 'Update footer line' });
      answer(id, 'Updated footer');
      return;
    }
    if (text === 'Branch task') {
      await mcp.call('add_file', { path: 'notes/branch.txt', content: 'Branch\n' });
      await mcp.call('submit', { summary: 'Add a note' });
      answer(id, 'Submitted branch note');
      return;
    }
    if (text.startsWith('Plan ')) {
      const planRead = await mcp.call('read_plan', {});
      const currentPlan = planRead.result?.content?.[0]?.text ?? '';
      if (currentPlan.startsWith('No plan exists')) {
        await mcp.call('add_file', {
          path: 'warden:plan.md',
          content: '# Release Plan\n\nCoordinate greeting rollout.\n\n## Steps\n- [ ] Update greeting header\n- [ ] Add rollout note\n',
        });
      } else {
        await mcp.call('add_edit', {
          path: 'warden:plan.md',
          old_text: '- [ ] Add rollout note',
          new_text: '- [ ] Add rollout note\n- [ ] Verify release notes',
        });
      }
      await mcp.call('submit', { summary: 'Propose branch release plan' });
      answer(id, 'Updated branch plan');
      return;
    }
    if (text.startsWith('Implement this planned step and mark it complete ([x]) in warden:plan.md:')) {
      const stepMatch = /-\s+\[\s\]\s+([^\r\n]+)/.exec(text);
      const stepText = stepMatch ? stepMatch[1].trim() : 'Update greeting header';
      await mcp.call('read_plan', {});
      await mcp.call('add_file', { path: 'notes/planned-step.txt', content: `Completed: ${stepText}\n` });
      await mcp.call('add_edit', {
        path: 'warden:plan.md',
        old_text: `- [ ] ${stepText}`,
        new_text: `- [x] ${stepText}`,
      });
      await mcp.call('submit', { summary: `Implement ${stepText}` });
      answer(id, `Completed step: ${stepText}`);
      return;
    }
  } finally {
    mcp.close();
  }
  answer(id, `Echo: ${text}`);
}

async function handle(message) {
  appendFileSync(journal, `${JSON.stringify({ pid: process.pid, cwd: process.cwd(), ...message })}\n`);
  if (!message.method) {
    const resolve = pending.get(message.id);
    pending.delete(message.id);
    resolve?.(message);
    return;
  }
  const { id, method, params = {} } = message;
  if (method === 'initialize') {
    if (mode === 'initialize-hangs') return;
    const authMethods = [
      { id: 'login', name: 'Fixture login' },
      { type: 'terminal', id: 'terminal-login', name: 'External login', args: ['login'] },
    ];
    result(id, {
      protocolVersion: mode === 'incompatible' ? 999 : 1,
      agentCapabilities: {
        loadSession: mode !== 'no-load',
        sessionCapabilities: {
          ...(mode === 'no-system-prompt' || process.env.WARDEN_FIXTURE_SYSTEM_PROMPT === 'unsupported'
            ? {}
            : { systemPrompt: mode === 'null-system-prompt' ? null : mode === 'invalid-system-prompt' ? true : mode === 'array-system-prompt' ? [] : {} }),
        },
      },
      agentInfo: { name: 'warden-fixture-agent', version: '1.0.0' },
      authMethods,
    });
    return;
  }
  if (method === 'authenticate') {
    authenticated = params.methodId === 'login';
    if (authenticated) result(id, {});
    else error(id, -32602, 'Unknown authentication method');
    return;
  }
  if (method === 'session/new') {
    mcpServers = params.mcpServers ?? [];
    if (params.systemPrompt && mode === 'reject-system-prompt') return error(id, -32602, 'System instructions could not be applied');
    if (requiresAuth && !authenticated) return error(id, -32000, 'Authentication required');
    if (mode === 'session-new-fails') return error(id, -32603, 'Provider is unavailable');
    if (mode === 'diagnostics-fails') {
      const secret = process.env.WARDEN_FIXTURE_LOG_VALUE;
      process.stderr.write(`Provider diagnostics: ${secret.slice(0, 7)}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      process.stderr.write(`${secret.slice(7)}\nAuthorization: Bearer private-stderr-value\n`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      return error(id, -32603, 'Provider setup failed', { details: `Failed with ${secret}`, rawInput: 'private-tool-input', prompt: 'private-prompt' });
    }
    if (mode === 'session-internal-fails') {
      process.stderr.write('Fixture stderr: workspace could not be opened\n');
      await new Promise((resolve) => setTimeout(resolve, 30));
      return error(id, -32603, 'Internal error', { details: 'Unable to open task workspace', api_key: 'sk-fixture-secret' });
    }
    if (mode === 'setup-permission')
      await request('session/request_permission', {
        sessionId: 'check-session',
        toolCall: { toolCallId: 'setup', title: 'Unexpected startup tool', kind: 'execute' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      });
    sessionId = `fixture-${process.pid}-${++sequence}`;
    if (mode === 'controls-streamed') {
      notify({ sessionUpdate: 'config_option_update', configOptions: configOptions() });
    }
    result(id, {
      sessionId,
      ...(controlsMode || legacyMode ? { modes } : {}),
      ...(controlsMode && mode !== 'controls-streamed' ? { configOptions: mode === 'controls-empty' ? [] : configOptions() } : {}),
    });
    return;
  }
  if (method === 'session/set_config_option') {
    if (mode === 'controls-reject') return error(id, -32602, 'Model is unavailable');
    if (mode === 'controls-response-race' || mode === 'controls-response-before') {
      model = 'deep';
      const response = configOptions();
      model = 'fast';
      const messages = [
        { id, result: { configOptions: response } },
        { method: 'session/update', params: { sessionId, update: { sessionUpdate: 'config_option_update', configOptions: configOptions() } } },
      ];
      batch(...(mode === 'controls-response-before' ? messages.reverse() : messages));
      return;
    }
    if (mode === 'controls-delayed') await new Promise((resolve) => setTimeout(resolve, 300));
    if (mode === 'controls-timeout' && !existsSync(`${journal}.delayed-config`)) {
      writeFileSync(`${journal}.delayed-config`, String(process.pid));
      delayedConfig = { id };
      await new Promise((resolve) => setTimeout(resolve, 30_000));
    }
    if (params.configId === 'model' || (mode === 'controls-model-alias' && params.configId === 'provider/model')) {
      model = params.value;
      if (customEffort) effort = model === 'deep' ? 'disabled' : 'auto';
    } else if (params.configId === 'thinking' && params.type === 'boolean') thinking = params.value;
    else if (params.configId === 'thinking-budget' && customEffort) effort = params.value;
    else if (params.configId === 'effort' && mode === 'controls-composer') effort = params.value;
    else if (params.configId === 'mode' && mode === 'controls-composer') agentMode = params.value;
    else return error(id, -32602, 'Unknown config option');
    // Changing one choice can also change another, so clients must replace the full result.
    if (model === 'deep') thinking = true;
    result(id, { configOptions: configOptions() });
    return;
  }
  if (method === 'session/set_mode') {
    modes.currentModeId = params.modeId;
    notify({ sessionUpdate: 'current_mode_update', currentModeId: params.modeId });
    result(id, {});
    return;
  }
  if (method === 'session/cancel') {
    if (turn) turn.cancelled = true;
    if (turn?.text === 'hold' || turn?.text === 'Hold task' || turn?.text === 'Second task' || turn?.text?.includes('VARIANT_HOLD')) {
      result(turn.id, { stopReason: 'cancelled' });
      turn = undefined;
    }
    return;
  }
  if (method !== 'session/prompt') return error(id, -32601, 'Unsupported fixture method');
  const sentText = params.prompt
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('');
  const text = params.prompt[0]?.type === 'text' ? params.prompt[0].text : sentText;
  turn = { id, text, cancelled: false };
  if (mode === 'workbench') {
    await handleWorkbenchPrompt(id, text);
    return;
  }
  if (text === 'crash') return process.exit(17);
  if (text === 'malformed') return result(id, { stopReason: 42 });
  if (text.startsWith('echo-error ')) {
    process.stderr.write(`Rejected prompt: ${text}\n`);
    return error(id, -32603, `Prompt failed: ${text}`);
  }
  if (text === 'hold' || text === 'neverfinish') return;
  if (text === 'state') {
    answer(id, JSON.stringify({ model, agentMode, legacyMode: modes.currentModeId, effort, thinking }));
    return;
  }
  if (text.startsWith('mcp ')) {
    const mcp = await openMcp();
    const output = [`tools: ${mcp.tools.join(',')}`];
    try {
      for (const [name, args] of JSON.parse(text.slice('mcp '.length))) {
        const reply = await mcp.call(name, args);
        output.push(`${name}${reply.result.isError ? ' failed' : ''}: ${reply.result.content[0].text}`);
      }
    } finally {
      mcp.close();
    }
    answer(id, output.join('\n---\n'));
    return;
  }
  if (text.startsWith('ask ')) {
    const input = JSON.parse(text.slice('ask '.length));
    if (input.announceToolCall) {
      notify({ sessionUpdate: 'tool_call', toolCallId: 'operation', title: 'Operation', ...input.announceToolCall });
    }
    const permission = await request('session/request_permission', {
      sessionId: input.foreign ? `${sessionId}-foreign` : sessionId,
      toolCall: { toolCallId: 'operation', ...(input.omitDefaultTitle ? {} : { title: 'Operation' }), ...input.toolCall },
      options: input.options ?? [
        { optionId: 'always', name: 'Always', kind: 'allow_always' },
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
    });
    const outcome = permission.result?.outcome;
    if (outcome?.outcome === 'selected' && outcome.optionId === 'allow' && input.writeIfAllowed)
      writeFileSync(path.join(process.cwd(), 'agent-wrote.txt'), 'written');
    answer(id, `Permission: ${JSON.stringify(outcome)}`);
    return;
  }
  if (text === 'wrong-session') update('agent', 'WRONG_SESSION_OUTPUT', `${sessionId}-foreign`);
  answer(id, `Echo: ${text}`);
}

if (mode === 'linger') {
  // Simulates a process that outlives closed stdin and ignores termination.
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
}
if (mode === 'controls-timeout') {
  process.on('SIGTERM', () => {
    if (delayedConfig) {
      result(delayedConfig.id, { configOptions: [{ ...configOptions()[0], currentValue: 'deep' }] });
    }
    setTimeout(() => process.exit(0), 10);
  });
}
createInterface({ input: process.stdin }).on('line', (line) => {
  try {
    Promise.resolve(handle(JSON.parse(line))).catch((failure) => {
      process.stderr.write(`${failure.stack}\n`);
      process.exitCode = 1;
    });
  } catch (failure) {
    process.stderr.write(`${failure.stack}\n`);
    process.exitCode = 1;
  }
});
