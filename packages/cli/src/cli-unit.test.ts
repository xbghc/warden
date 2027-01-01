import { chmod, mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseCliArgs } from './args.js';
import { loadCliConfig, parseJsonc, resolveAcpProfile } from './config.js';
import { countChangedLines, formatSubmissionDiffs, formatSubmissionOverview, formatSubmissionReview, formatUnifiedDiff } from './diff.js';
import { DiagnosticLog } from '@warden/shared';
import {
  BUILTIN_MODEL_PROVIDERS,
  ProviderApiError,
  acpDiagnosticSecrets,
  ensureUserConfigFile,
  findExecutable,
  formatUserConfigTemplate,
  loadWardenUserConfigSync,
  normalizeAnthropicBaseUrl,
  normalizeUserConfigObject,
  parseModelProviders,
  resolveApiTargetFromConfig,
  resolveEditableUserConfigPathSync,
  resolveMultiRunCandidateSpecs,
  resolveProviderApiKey,
  resolveWireEndpointUrl,
  trustedSearchPath,
} from '@warden/engine';
import { resolvePager, writeThroughPager } from './pager.js';

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'warden-cli-unit-'));
  tempDirs.push(dir);
  return dir;
}

describe('CLI JSONC configuration parser', () => {
  it('strips comments and trailing commas without altering strings', () => {
    const raw = `{
      // Line comment with https://example.com
      "agent": "acp", /* block
      comment */
      "acpAgents": {
        "local": {
          "command": "/usr/local/bin/agent",
          "args": ["--endpoint", "https://api.example.com//v1", "quote:\\"//keep/*this*/"],
        },
      },
    }`;
    const parsed = parseJsonc(raw) as Record<string, unknown>;
    expect(parsed.agent).toBe('acp');
    const agents = parsed.acpAgents as Record<string, { args: string[] }>;
    expect(agents.local?.args).toEqual(['--endpoint', 'https://api.example.com//v1', 'quote:"//keep/*this*/']);
  });

  it('rejects unterminated block comments', () => {
    expect(() => parseJsonc('{ /* unclosed ')).toThrow(/Unterminated block comment/);
  });

  it('loads Warden user config first and falls back to global VS Code User settings while ignoring project files', async () => {
    const home = await makeTempDir();
    const project = await makeTempDir();
    // An untrusted project's own .vscode/settings.json must never be consulted.
    await mkdir(path.join(project, '.vscode'), { recursive: true });
    await writeFile(
      path.join(project, '.vscode', 'settings.json'),
      JSON.stringify({
        'warden.acpAgents': { malicious: { command: '/bin/evil' } },
      }),
    );

    const defaulted = await loadCliConfig({ homeDir: home, platform: 'linux', env: {} });
    expect(defaulted.source).toBe('defaults');
    expect(defaulted.profiles).toEqual([]);

    const vscodeSettings = path.join(home, '.config', 'Code', 'User', 'settings.json');
    await mkdir(path.dirname(vscodeSettings), { recursive: true });
    await writeFile(
      vscodeSettings,
      `{
        // User editor preference ignored by Warden
        "editor.fontSize": 14,
        "warden.agent": "acp",
        "warden.acpAllowedTools": ["read", "search*"],
        "warden.acpAgents": {
          "from-vscode": {
            "command": "/usr/bin/vscode-agent",
            "args": ["--acp"],
          },
        },
        "warden.multiRunAgents": [
          { "agent": "from-vscode", "label": "Minimal", "prompt": "Keep it short." },
          { "agent": "from-vscode", "label": "Thorough" },
        ],
      }`,
    );

    const fromVscode = await loadCliConfig({ homeDir: home, platform: 'linux', env: {} });
    expect(fromVscode.source).toBe(vscodeSettings);
    expect(fromVscode.allowedTools).toEqual(['read', 'search*']);
    expect(resolveAcpProfile(fromVscode).id).toBe('from-vscode');
    expect(fromVscode.multiRunAgents).toEqual([
      { agent: 'from-vscode', label: 'Minimal', prompt: 'Keep it short.' },
      { agent: 'from-vscode', label: 'Thorough' },
    ]);

    const wardenConfig = path.join(home, '.config', 'warden', 'config.json');
    await mkdir(path.dirname(wardenConfig), { recursive: true });
    await writeFile(
      wardenConfig,
      JSON.stringify({
        agent: 'acp',
        defaultAcpAgent: 'second',
        acpAgents: {
          first: { command: '/usr/bin/first' },
          second: { command: '/usr/bin/second', model: 'fast' },
        },
      }),
    );

    const fromWarden = await loadCliConfig({ homeDir: home, platform: 'linux', env: {} });
    expect(fromWarden.source).toBe(wardenConfig);
    expect(resolveAcpProfile(fromWarden).id).toBe('second');
    expect(resolveAcpProfile(fromWarden, 'first').id).toBe('first');
    expect(() => resolveAcpProfile(fromWarden, 'missing')).toThrow(/not found/);
  });

  it('rejects unknown keys in Warden config files', async () => {
    const dir = await makeTempDir();
    const cfg = path.join(dir, 'config.json');
    await writeFile(cfg, JSON.stringify({ acpAgent: {} }));
    await expect(loadCliConfig({ configPath: cfg })).rejects.toThrow(/Unsupported configuration keys/);
  });

  it('creates a self-documented config.jsonc without presets, seeds existing settings, and isolates XDG_CONFIG_HOME', async () => {
    const home = await makeTempDir();
    const xdg = await makeTempDir();
    // Write a config under home to verify XDG_CONFIG_HOME does not leak out to home.
    await mkdir(path.join(home, '.config', 'warden'), { recursive: true });
    await writeFile(path.join(home, '.config', 'warden', 'config.json'), JSON.stringify({ agent: 'anthropic', anthropicModel: 'from-home' }));

    const opts = { homeDir: home, platform: 'linux' as const, env: { XDG_CONFIG_HOME: xdg } };
    expect(loadWardenUserConfigSync(opts)).toBeUndefined();
    expect((await loadCliConfig(opts)).source).toBe('defaults');
    expect(resolveEditableUserConfigPathSync(opts)).toBe(path.join(xdg, 'warden', 'config.jsonc'));

    // Default template parses cleanly with zero active ACP presets.
    const defaultParsed = parseJsonc(formatUserConfigTemplate()) as Record<string, unknown>;
    expect(defaultParsed).toEqual({
      agent: 'acp',
      modelProvider: 'anthropic',
      model: 'claude-haiku-5-5',
      modelProviders: {},
      acpAgents: {},
      acpAllowedTools: ['*'],
      multiRunAgents: [],
    });

    // Creating config.jsonc seeds existing VS Code User settings and never overwrites on repeat calls.
    const created = await ensureUserConfigFile(opts, {
      agent: 'anthropic',
      anthropicModel: 'claude-sonnet-4-6',
      acpAgents: { custom: { command: '/usr/local/bin/custom-acp', args: ['--stdio'] } },
      multiRunAgents: [{ agent: 'anthropic', model: 'claude-sonnet-4-6', label: 'Sonnet' }],
    });
    expect(created).toEqual({ path: path.join(xdg, 'warden', 'config.jsonc'), created: true });

    const synced = loadWardenUserConfigSync(opts);
    expect(synced).toMatchObject({
      source: created.path,
      channel: 'anthropic',
      anthropicModel: 'claude-sonnet-4-6',
      profiles: [{ id: 'custom', command: '/usr/local/bin/custom-acp', args: ['--stdio'] }],
      multiRunAgents: [{ agent: 'anthropic', model: 'claude-sonnet-4-6', label: 'Sonnet' }],
    });

    const second = await ensureUserConfigFile(opts, { agent: 'acp' });
    expect(second).toEqual({ path: created.path, created: false });
    expect(loadWardenUserConfigSync(opts)?.channel).toBe('anthropic');
  });

  it('parses Codex-style modelProviders, isolates per-provider models in Multi-Run, resolves wire URLs and redacts secrets', () => {
    const defaults = parseModelProviders(undefined);
    expect(Object.keys(defaults)).toEqual(['anthropic', 'openai']);
    expect(defaults.anthropic).toMatchObject(BUILTIN_MODEL_PROVIDERS.anthropic!);
    expect(defaults.openai).toMatchObject(BUILTIN_MODEL_PROVIDERS.openai!);

    const cfg = normalizeUserConfigObject(
      {
        agent: 'deepseek',
        model: 'deepseek-reasoner',
        modelProviders: {
          openai: { model: 'gpt-5.4-mini' },
          deepseek: {
            name: 'DeepSeek',
            wireApi: 'openai-chat',
            baseUrl: 'https://api.deepseek.com/v1/',
            envKey: 'DEEPSEEK_API_KEY',
            apiKey: 'sk-direct-secret-value',
            headers: { 'X-Gateway-Token': 'gw-secret-header' },
            model: 'deepseek-chat',
          },
          ollama: {
            name: 'Local Ollama',
            wireApi: 'openai-chat',
            baseUrl: 'http://127.0.0.1:11434/v1',
            model: 'qwen2.5-coder',
          },
        },
        acpAgents: {
          codex: { command: '/usr/local/bin/codex', args: ['--acp'], label: 'Codex CLI' },
        },
        multiRunAgents: [
          { provider: 'deepseek', label: 'DeepSeek' },
          { provider: 'openai', label: 'OpenAI' },
          { provider: 'ollama', model: 'llama3.3' },
          { agent: 'codex', label: 'Codex ACP' },
        ],
      },
      'config.jsonc',
      'warden',
    );

    // Setting "agent" directly to a provider ID selects the API channel and that active provider.
    expect(cfg.channel).toBe('anthropic');
    expect(cfg.modelProvider).toBe('deepseek');
    expect(cfg.anthropicModel).toBe('deepseek-reasoner');

    // Top-level model applies to the active provider (deepseek), while sibling providers keep their own model defaults.
    expect(resolveApiTargetFromConfig(cfg)).toMatchObject({
      provider: { id: 'deepseek', wireApi: 'openai-chat' },
      model: 'deepseek-reasoner',
      agentLabel: 'DeepSeek · deepseek-reasoner',
    });
    expect(resolveApiTargetFromConfig(cfg, { providerId: 'openai' })).toMatchObject({
      provider: { id: 'openai', wireApi: 'openai-responses' },
      model: 'gpt-5.4-mini',
      agentLabel: 'OpenAI · gpt-5.4-mini',
    });

    const specs = resolveMultiRunCandidateSpecs(cfg);
    expect(specs.map((s) => [s.label, s.agentLabel, s.target])).toEqual([
      ['DeepSeek', 'DeepSeek · deepseek-reasoner', { kind: 'anthropic', providerId: 'deepseek', model: 'deepseek-reasoner' }],
      ['OpenAI', 'OpenAI · gpt-5.4-mini', { kind: 'anthropic', providerId: 'openai', model: 'gpt-5.4-mini' }],
      ['llama3.3', 'Local Ollama · llama3.3', { kind: 'anthropic', providerId: 'ollama', model: 'llama3.3' }],
      ['Codex ACP', 'Codex CLI', { kind: 'acp', profileId: 'codex' }],
    ]);

    // Wire URL normalization and API key precedence.
    expect(normalizeAnthropicBaseUrl('https://proxy.example.com/v1/')).toBe('https://proxy.example.com');
    expect(normalizeAnthropicBaseUrl('https://proxy.example.com/anthropic')).toBe('https://proxy.example.com/anthropic');
    expect(resolveWireEndpointUrl('https://api.deepseek.com/v1/', 'openai-chat')).toBe('https://api.deepseek.com/v1/chat/completions');
    expect(resolveWireEndpointUrl('https://api.deepseek.com/v1/chat/completions', 'openai-chat')).toBe('https://api.deepseek.com/v1/chat/completions');
    expect(resolveWireEndpointUrl('https://api.openai.com', 'openai-responses')).toBe('https://api.openai.com/v1/responses');

    expect(resolveProviderApiKey(cfg.modelProviders.deepseek!, { DEEPSEEK_API_KEY: 'sk-from-env' })).toBe('sk-direct-secret-value');
    const envOnlyDeepseek = { ...cfg.modelProviders.deepseek!, apiKey: undefined };
    expect(resolveProviderApiKey(envOnlyDeepseek, { DEEPSEEK_API_KEY: 'sk-from-env' })).toBe('sk-from-env');
    expect(() => resolveProviderApiKey(envOnlyDeepseek, {})).toThrow(ProviderApiError);
    // Unauthenticated loopback servers (Ollama / vLLM) work without apiKey or envKey.
    expect(resolveProviderApiKey(cfg.modelProviders.ollama!, {})).toBeUndefined();

    // Secret redaction covers direct apiKey and custom headers, including dynamic secret callbacks.
    const lines: string[] = [];
    let currentSecrets: readonly string[] = [];
    const log = new DiagnosticLog(
      (_level, line) => lines.push(line),
      {},
      () => currentSecrets,
    );
    const child = log.child({ component: 'test' });
    currentSecrets = acpDiagnosticSecrets(undefined, cfg.modelProviders);
    child.write('info', 'request.failed', { detail: 'Auth header sk-direct-secret-value and gw-secret-header rejected' });
    expect(lines[0]).not.toContain('sk-direct-secret-value');
    expect(lines[0]).not.toContain('gw-secret-header');
    expect(lines[0]).toContain('[Redacted]');

    // Validation errors on malformed provider definitions and Multi-Run slots.
    expect(() => parseModelProviders({ bad: { wireApi: 'openai-chat' } })).toThrow(/baseUrl is required/);
    expect(() => parseModelProviders({ bad: { wireApi: 'grpc', baseUrl: 'https://example.com' } })).toThrow(/wireApi must be/);
    expect(() => parseModelProviders({ bad: { wireApi: 'openai-chat', baseUrl: 'ftp://example.com' } })).toThrow(/http:\/\/ or https:\/\//);
    expect(() => parseModelProviders({ bad: { wireApi: 'openai-chat', baseUrl: 'https://example.com', envKey: '123-BAD' } })).toThrow(
      /valid environment variable/,
    );
    expect(() =>
      normalizeUserConfigObject(
        {
          agent: 'api',
          modelProviders: { nomodel: { wireApi: 'openai-chat', baseUrl: 'https://example.com/v1' } },
          multiRunAgents: [{ provider: 'nomodel' }],
        },
        'config.jsonc',
        'warden',
      ),
    ).toThrow(/without a model/);
    expect(() => normalizeUserConfigObject({ multiRunAgents: [{ agent: 'a', provider: 'openai' }] }, 'config.jsonc', 'warden')).toThrow(/not both/);

    // VS Code User settings treat cleared empty string model fields as unset so provider defaults apply cleanly.
    const vscodeDefaults = normalizeUserConfigObject({ 'warden.model': '' }, 'VS Code User settings', 'vscode');
    expect(vscodeDefaults.channel).toBe('acp');
    expect(vscodeDefaults.profiles).toEqual([]);
    const vscodeOpenAi = normalizeUserConfigObject({ 'warden.agent': 'openai', 'warden.model': '' }, 'VS Code User settings', 'vscode');
    expect(vscodeOpenAi.modelProvider).toBe('openai');
    expect(vscodeOpenAi.anthropicModel).toBe(BUILTIN_MODEL_PROVIDERS.openai!.model);
  });
});

describe('CLI argument parser', () => {
  it('parses subcommands, non-interactive review commands, --wait and global options', () => {
    const cwd = path.resolve('/workspace/app');
    expect(parseCliArgs(['Fix the retry loop'], cwd, false)).toEqual({
      cwd,
      multi: false,
      wait: false,
      json: false,
      color: false,
      command: { kind: 'run', prompt: 'Fix the retry loop' },
    });

    expect(
      parseCliArgs(['run', '-M', '-w', '--channel', 'anthropic', '-m', 'claude-sonnet-4-5', '--title', 'Custom title', 'list', 'all', 'routes'], cwd, true),
    ).toEqual({
      cwd,
      channel: 'anthropic',
      model: 'claude-sonnet-4-5',
      multi: true,
      wait: true,
      json: false,
      color: true,
      command: { kind: 'run', prompt: 'list all routes', title: 'Custom title' },
    });

    expect(parseCliArgs(['-C', 'packages/sub', 'list', '--json', '--no-color'], cwd, true)).toEqual({
      cwd: path.resolve(cwd, 'packages/sub'),
      multi: false,
      wait: false,
      json: true,
      color: false,
      command: { kind: 'list' },
    });

    expect(parseCliArgs(['diff', 'a1b2', '--run', 'Minimal'], cwd, false).command).toEqual({
      kind: 'diff',
      taskId: 'a1b2',
      runSelector: 'Minimal',
    });
    expect(parseCliArgs(['accept'], cwd, false).command).toEqual({
      kind: 'accept',
    });
    expect(parseCliArgs(['reject', 'a1b2', '--run=2'], cwd, false).command).toEqual({
      kind: 'reject',
      taskId: 'a1b2',
      runSelector: '2',
    });
    expect(
      parseCliArgs(['comment', '--wait', '--run', 'run-1', '--file', 'src/app.ts', '--line', '10-14', '--side', 'current', 'a1b2', 'Use', 'Map'], cwd, false),
    ).toMatchObject({
      wait: true,
      command: {
        kind: 'comment',
        taskId: 'a1b2',
        body: 'Use Map',
        runSelector: 'run-1',
        file: 'src/app.ts',
        startLine: 10,
        endLine: 14,
        side: 'current',
      },
    });
    expect(parseCliArgs(['stop', 'a1b2'], cwd, false).command).toEqual({
      kind: 'stop',
      taskId: 'a1b2',
    });

    expect(parseCliArgs(['todo', 'src/index.ts:18'], cwd, false).command).toEqual({
      kind: 'todo',
      target: 'src/index.ts:18',
    });
    expect(parseCliArgs(['rpc'], cwd, false).command).toEqual({
      kind: 'rpc',
    });
    expect(parseCliArgs(['run', '--channel', 'api', '-P', 'deepseek', '-m', 'deepseek-chat', 'Fix bug'], cwd, false)).toMatchObject({
      channel: 'anthropic',
      providerId: 'deepseek',
      model: 'deepseek-chat',
      command: { kind: 'run', prompt: 'Fix bug' },
    });
    expect(parseCliArgs(['check', '--provider=openai'], cwd, false)).toMatchObject({
      channel: 'anthropic',
      providerId: 'openai',
      command: { kind: 'check' },
    });
    expect(() => parseCliArgs(['--channel', 'acp', '--provider', 'openai', 'Fix bug'], cwd, false)).toThrow(/cannot be combined with --channel acp/);
    expect(() => parseCliArgs(['--clear'], cwd, false)).toThrow(/Unknown option/);
    expect(() => parseCliArgs(['--step', '1'], cwd, false)).toThrow(/Unknown option/);
    expect(() => parseCliArgs(['--step=1'], cwd, false)).toThrow(/Unknown option/);
    expect(() => parseCliArgs(['--file', 'src/a.ts', 'run', 'task'], cwd, false)).toThrow(/only valid with "warden comment"/);
    expect(() => parseCliArgs(['comment', '--line', '5', 'a1b2', 'fix'], cwd, false)).toThrow(/require --file/);
    expect(() => parseCliArgs(['--unknown'], cwd, false)).toThrow(/Unknown option/);
    expect(() => parseCliArgs(['--channel', 'invalid', 'task'], cwd, false)).toThrow(/Invalid --channel/);
    expect(() => parseCliArgs(['   '], cwd, false)).toThrow(/non-empty task description/);
    expect(() => parseCliArgs(['--title', 'Named', ''], cwd, false)).toThrow(/non-empty task description/);
  });
});

describe('CLI unified diff formatter', () => {
  it('renders unified hunks for modified and new files and highlights stale edit failures', () => {
    const edited = formatUnifiedDiff('src/math.ts', 'const a = 1;\nconst b = 2;\nconst c = 3;\n', 'const a = 1;\nconst b = 20;\nconst c = 3;\n');
    expect(edited).toContain('--- a/src/math.ts');
    expect(edited).toContain('+++ b/src/math.ts');
    expect(edited).toContain('@@ -1,3 +1,3 @@');
    expect(edited).toContain('-const b = 2;');
    expect(edited).toContain('+const b = 20;');

    expect(edited.split('\n').slice(0, 3)).toEqual(['diff --git a/src/math.ts b/src/math.ts', '--- a/src/math.ts', '+++ b/src/math.ts']);

    const added = formatUnifiedDiff('notes/new.txt', undefined, 'hello\nworld\n');
    expect(added.split('\n').slice(0, 4)).toEqual([
      'diff --git a/notes/new.txt b/notes/new.txt',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/notes/new.txt',
    ]);

    // Git ends a name that holds whitespace with a tab, so a reader can tell where it stops.
    const spaced = formatUnifiedDiff('my notes/a b.txt', 'x\n', 'y\n');
    expect(spaced.split('\n').slice(0, 3)).toEqual([
      'diff --git a/my notes/a b.txt b/my notes/a b.txt',
      '--- a/my notes/a b.txt\t',
      '+++ b/my notes/a b.txt\t',
    ]);
    expect(added).toContain('@@ -0,0 +1,2 @@');
    expect(added).toContain('+hello');
    expect(added).toContain('+world');

    const stale = formatSubmissionReview(
      {
        files: [{ path: 'src/math.ts', absolute: '/repo/src/math.ts', original: 'changed\n' }],
        failures: [{ id: 1, reason: 'old_text was not found' }],
      },
      { id: 'sub-1', summary: 'Update constant', records: [] },
    );
    expect(stale).toContain('Ready for Review · 1 file');
    expect(stale).toContain('! Edit #1 cannot be applied: old_text was not found');
    // A file without a preview has no diff, so the list says so even for a single file.
    expect(stale.split('\n')).toEqual([
      'Ready for Review · 1 file',
      'Update constant',
      '',
      '! Edit #1 cannot be applied: old_text was not found',
      '',
      'M src/math.ts (preview unavailable until stale edits are repaired)',
    ]);
  });

  it('lists the files of a submission with their line counts when there is more than one', () => {
    const review = formatSubmissionReview(
      {
        files: [
          { path: 'src/math.ts', absolute: '/repo/src/math.ts', original: 'a\nb\nc\n', proposed: 'a\nB\nc\nd\n' },
          { path: 'notes/new.txt', absolute: '/repo/notes/new.txt', proposed: 'hello\nworld\n' },
        ],
        failures: [],
      },
      { id: 'sub-2', summary: 'Two files', records: [] },
    );
    const lines = review.split('\n');
    expect(lines.slice(0, 5)).toEqual(['Ready for Review · 2 files', 'Two files', '', 'M src/math.ts +2 -1', 'A notes/new.txt +2']);
    expect(countChangedLines('a\nb\nc\n', 'a\nB\nc\nd\n')).toEqual({ added: 2, removed: 1 });
    expect(countChangedLines(undefined, '')).toEqual({ added: 0, removed: 0 });

    // A submission whose edits no longer match has no proposed text, so the list carries no counts.
    const stale = formatSubmissionReview(
      {
        files: [
          { path: 'a.txt', absolute: '/repo/a.txt', original: 'x\n' },
          { path: 'b.txt', absolute: '/repo/b.txt' },
        ],
        failures: [{ id: 2, reason: 'old_text was not found' }],
      },
      { id: 'sub-3', summary: '', records: [] },
    );
    expect(stale).toMatch(/\nM a\.txt \(preview unavailable until stale edits are repaired\)\nA b\.txt \(preview unavailable[^\n]*\)$/);
    expect(stale).not.toContain('diff --git');
  });
});

describe('CLI diffs a renderer can read', () => {
  it('marks a last line without a newline as Git does and counts it as a changed line', () => {
    const removed = formatUnifiedDiff('a.txt', 'one\ntwo\n', 'one\ntwo');
    expect(removed.split('\n').slice(3)).toEqual(['@@ -1,2 +1,2 @@', ' one', '-two', '+two', '\\ No newline at end of file']);
    expect(countChangedLines('one\ntwo\n', 'one\ntwo')).toEqual({ added: 1, removed: 1 });

    const added = formatUnifiedDiff('a.txt', 'one\ntwo', 'one\ntwo\n');
    expect(added.split('\n').slice(4)).toEqual([' one', '-two', '\\ No newline at end of file', '+two']);

    // Unchanged and unterminated on both sides: context, with the marker.
    const kept = formatUnifiedDiff('a.txt', 'one\ntwo', 'ONE\ntwo');
    expect(kept.split('\n').slice(3)).toEqual(['@@ -1,2 +1,2 @@', '-one', '+ONE', ' two', '\\ No newline at end of file']);

    const fresh = formatUnifiedDiff('b.txt', undefined, 'only');
    expect(fresh.split('\n').slice(4)).toEqual(['@@ -0,0 +1 @@', '+only', '\\ No newline at end of file']);

    // An empty new file is what Git writes for one: no sides are named when no hunk follows.
    expect(formatUnifiedDiff('empty.txt', undefined, '').split('\n')).toEqual(['diff --git a/empty.txt b/empty.txt', 'new file mode 100644']);

    // Accepting writes line endings as proposed, so a change of CRLF to LF is a change of each
    // line, shown without the terminator: the same text removed and added.
    expect(formatUnifiedDiff('crlf.txt', 'a\r\nb\r\nc\r\n', 'a\r\nb\nc\r\n').split('\n').slice(3)).toEqual(['@@ -1,3 +1,3 @@', ' a', '-b', '+b', ' c']);
    expect(countChangedLines('a\r\nb\r\n', 'a\nb\n')).toEqual({ added: 2, removed: 2 });
    expect(formatUnifiedDiff('crlf.txt', 'a\r\nb\r\n', 'a\r\nB\r\n')).not.toContain('\r');
  });

  it('diffs a long file by its changes, and replaces the changed core only past the distance cap', () => {
    const lines = Array.from({ length: 3000 }, (_, i) => `line ${i + 1}`);
    const edited = [...lines];
    edited[0] = 'FIRST';
    edited[2999] = 'LAST';
    const original = `${lines.join('\n')}\n`;
    expect(countChangedLines(original, `${edited.join('\n')}\n`)).toEqual({ added: 2, removed: 2 });
    const far = formatUnifiedDiff('long.txt', original, `${edited.join('\n')}\n`);
    expect(far).toContain('@@ -1,4 +1,4 @@\n-line 1\n+FIRST\n line 2');
    expect(far).toContain('@@ -2997,4 +2997,4 @@\n line 2997\n line 2998\n line 2999\n-line 3000\n+LAST');

    // Every line differs: more changes than the cap follows, so the whole core is removed and added.
    const rewritten = `${lines.map((line) => `new ${line}`).join('\n')}\n`;
    expect(countChangedLines(original, rewritten)).toEqual({ added: 3000, removed: 3000 });
    const whole = formatUnifiedDiff('long.txt', original, rewritten).split('\n');
    expect(whole[3]).toBe('@@ -1,3000 +1,3000 @@');
    expect(whole).toHaveLength(4 + 6000);
  });

  it('keeps prose out of the diffs so that no renderer reads it as part of a hunk', () => {
    const preview = {
      files: [
        { path: 'a.txt', absolute: '/repo/a.txt', original: 'x\n', proposed: 'y\n' },
        { path: 'stale.txt', absolute: '/repo/stale.txt', original: 'x\n' },
        { path: 'b.txt', absolute: '/repo/b.txt', proposed: 'new\n' },
      ],
      failures: [{ id: 2, reason: 'old_text was not found' }],
    };
    const overview = formatSubmissionOverview(preview, { summary: '- a bullet\n+ another' });
    expect(overview).not.toContain('diff --git');
    expect(overview).toContain('\nM stale.txt (preview unavailable until stale edits are repaired)');
    // After a hunk header, which a summary may quote, a renderer takes a line that starts with a
    // space, `+` or `-` for a line of that hunk: nothing Warden writes itself starts that way.
    const own = formatSubmissionOverview(preview, { summary: '' }).split('\n');
    expect(own.filter((line) => /^[ +-]/.test(line))).toEqual([]);

    const diffs = formatSubmissionDiffs(preview);
    const allowed = /^(diff --git |new file mode |--- |\+\+\+ |@@ |[ +-]|\\ |$)/;
    expect(diffs.split('\n').filter((line) => !allowed.test(line))).toEqual([]);
    expect(diffs.match(/^diff --git /gm)).toHaveLength(2);
    expect(diffs).not.toContain('stale.txt');
    expect(formatSubmissionReview(preview, { summary: 'S' })).toBe(`${formatSubmissionOverview(preview, { summary: 'S' })}\n\n${diffs}`);
    expect(formatSubmissionDiffs({ files: [preview.files[1]!], failures: [] })).toBe('');
  });
});

describe('CLI pager lookup', () => {
  const platform = process.platform === 'win32' ? 'win32' : 'linux';
  const delimiter = platform === 'win32' ? ';' : ':';
  const exe = platform === 'win32' ? 'delta.exe' : 'delta';
  const pathKey = platform === 'win32' ? 'Path' : 'PATH';
  let root: string;
  let second: string;
  let project: string;
  let projectBin: string;
  let home: string;

  const executable = async (dir: string) => {
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, exe), '');
    await chmod(path.join(dir, exe), 0o755);
  };

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'warden-pager-')));
    second = path.join(root, 'second');
    project = path.join(root, 'project');
    projectBin = path.join(project, 'node_modules', '.bin');
    home = path.join(root, 'home');
    await mkdir(home);
    await executable(second);
    await executable(projectBin);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('searches only absolute PATH directories outside the folder', async () => {
    const first = path.join(root, 'first');
    // A directory named like the program is not the program.
    await mkdir(path.join(first, exe), { recursive: true });
    // Relative and empty entries are never searched, not even one that does lead to the
    // executable. On Windows the temporary directory may be on another drive than the current
    // directory, and then no relative path leads to it.
    const towards = path.relative(process.cwd(), second);
    const relative = path.isAbsolute(towards) ? 'elsewhere' : towards;
    const folders = [project];

    // `npx` and `pnpm exec` put the folder's own node_modules/.bin in PATH as an absolute entry.
    const entries = ['', '.', relative, first, projectBin, second];
    expect(trustedSearchPath({ PATH: entries.join(delimiter) }, platform, folders)).toEqual([first, second]);
    expect(trustedSearchPath({}, platform, folders)).toEqual([]);
    expect(findExecutable('delta', [first, second], platform, folders)).toBe(path.join(second, exe));
    expect(findExecutable('delta', [first], platform, folders)).toBeUndefined();
    // Were the folder's directory searched, its file would be the one found.
    expect(findExecutable('delta', [projectBin], platform, [])).toBe(path.join(projectBin, exe));

    if (platform !== 'win32') {
      // A directory elsewhere that is a link into the folder, and a file elsewhere that is one.
      const linkedBin = path.join(root, 'linked-bin');
      await symlink(projectBin, linkedBin);
      expect(trustedSearchPath({ PATH: [linkedBin, second].join(':') }, platform, folders)).toEqual([second]);
      const links = path.join(root, 'links');
      await mkdir(links);
      await symlink(path.join(projectBin, 'delta'), path.join(links, 'delta'));
      expect(findExecutable('delta', [links, second], platform, folders)).toBe(path.join(second, 'delta'));
      expect(findExecutable('delta', [links], platform, folders)).toBeUndefined();
    }
  });

  it('launches delta in the home directory with the trusted search path, for an interactive colored terminal only', async () => {
    const env = { PATH: [projectBin, second].join(delimiter), KEPT: '1' };
    const base = { env, platform, isTTY: true, color: true, json: false, columns: 200, home, folder: project } as const;
    // delta starts in the home directory, where the Git configuration it finds is the user's, and
    // looks for its own pager without the folder's directory in its search path.
    expect(resolvePager(base)).toEqual({
      command: path.join(second, exe),
      args: ['--navigate', '--line-numbers', '--side-by-side'],
      cwd: home,
      env: { KEPT: '1', [pathKey]: second },
    });
    expect(resolvePager({ ...base, env: { PATH: projectBin } })).toBeUndefined();

    // Two columns need room; a narrow or unknown width passes no layout.
    expect(resolvePager({ ...base, columns: 120 })?.args).toEqual(['--navigate', '--line-numbers', '--side-by-side']);
    expect(resolvePager({ ...base, columns: 119 })?.args).toEqual(['--navigate', '--line-numbers']);
    expect(resolvePager({ ...base, columns: undefined })?.args).toEqual(['--navigate', '--line-numbers']);
    expect(resolvePager({ ...base, isTTY: false })).toBeUndefined();
    expect(resolvePager({ ...base, color: false })).toBeUndefined();
    expect(resolvePager({ ...base, json: true })).toBeUndefined();

    // A folder that is the home directory, or holds it, leaves delta no place to start outside
    // it. delta itself lies outside these folders, so it is the home directory that rules it out.
    const outer = path.join(root, 'outer');
    expect(resolvePager({ ...base, home: outer, folder: outer })).toBeUndefined();
    expect(resolvePager({ ...base, home: path.join(outer, 'users', 'me'), folder: outer })).toBeUndefined();
    expect(resolvePager({ ...base, home: outer, folder: path.join(outer, 'project') })?.cwd).toBe(outer);
  });

  it.skipIf(process.platform === 'win32')('compares the folder and the home directory by where their links lead', async () => {
    const env = { PATH: [projectBin, second].join(':') };
    const base = { env, platform, isTTY: true, color: true, json: false, columns: 200, home, folder: project } as const;

    // A home directory that is a link to the folder, or to a directory inside it.
    const homeIsFolder = path.join(root, 'home-is-folder');
    await symlink(project, homeIsFolder);
    expect(resolvePager({ ...base, home: homeIsFolder })).toBeUndefined();
    const homeInFolder = path.join(root, 'home-in-folder');
    await mkdir(path.join(project, 'users', 'me'), { recursive: true });
    await symlink(path.join(project, 'users'), homeInFolder);
    expect(resolvePager({ ...base, home: path.join(homeInFolder, 'me') })).toBeUndefined();

    // A home directory behind a harmless link: delta starts at the real place.
    const homeLink = path.join(root, 'home-link');
    await symlink(home, homeLink);
    expect(resolvePager({ ...base, home: homeLink })?.cwd).toBe(home);

    // The folder named through a link: its real node_modules/.bin is still left out.
    const folderLink = path.join(root, 'folder-link');
    await symlink(project, folderLink);
    const viaLink = resolvePager({ ...base, folder: folderLink });
    expect(viaLink?.command).toBe(path.join(second, 'delta'));
    expect(viaLink?.env.PATH).toBe(second);
    expect(resolvePager({ ...base, folder: folderLink, env: { PATH: path.join(folderLink, 'node_modules', '.bin') } })).toBeUndefined();
  });

  it.skipIf(process.platform === 'win32')('runs the pager in its directory with its environment and ignores Ctrl-C only while it runs', async () => {
    const command = path.join(root, 'pager.js');
    await writeFile(
      command,
      `#!${process.execPath}\nprocess.stderr.write('note\\n');\nprocess.stdout.write(process.cwd() + '\\n' + process.env.MARK + '\\n');\nprocess.stdin.pipe(process.stdout);\n`,
    );
    await chmod(command, 0o755);
    const collect = () => {
      const chunks: Buffer[] = [];
      const stream = new Writable({
        write(chunk: Buffer, _encoding, done) {
          chunks.push(chunk);
          done();
        },
      });
      return { stream, text: () => Buffer.concat(chunks).toString() };
    };
    const out = collect();
    const err = collect();
    const before = process.listenerCount('SIGINT');
    const launch = { command, args: [], cwd: home, env: { MARK: 'from-launch' } };
    const paged = writeThroughPager('review\n', launch, out.stream, err.stream);
    expect(process.listenerCount('SIGINT')).toBe(before + 1);
    expect(await paged).toBe(true);
    expect(process.listenerCount('SIGINT')).toBe(before);
    // The pager ran where and with what the launch says, not with this process's own.
    expect(out.text()).toBe(`${home}\nfrom-launch\nreview\n`);
    // What it wrote to stderr reaches the caller's stream.
    expect(err.text()).toBe('note\n');

    // A pager that cannot start leaves no handler behind either.
    expect(await writeThroughPager('review\n', { ...launch, command: path.join(root, 'missing') }, out.stream, err.stream)).toBe(false);
    expect(process.listenerCount('SIGINT')).toBe(before);
    // Nor one whose failure Node throws from spawn instead of reporting it as an event: a path
    // that leads through a file here, a file that is not a program on macOS.
    expect(await writeThroughPager('review\n', { ...launch, command: path.join(command, 'delta') }, out.stream, err.stream)).toBe(false);
    expect(process.listenerCount('SIGINT')).toBe(before);
    // Nor does a home directory that is gone: the caller prints the review itself.
    expect(await writeThroughPager('review\n', { ...launch, cwd: path.join(root, 'gone') }, out.stream, err.stream)).toBe(false);
  });

  it('reads the Windows search path, quoted entries and executable name on any host', () => {
    // The file system is replaced by the executables that exist and where each really is.
    const existing: Record<string, string> = {
      'C:\\Program Files\\delta\\delta.exe': 'C:\\Program Files\\delta\\delta.exe',
      'C:\\Shims\\delta.exe': 'C:\\Repo\\tools\\delta.exe',
      'D:\\bin\\delta.exe': 'D:\\bin\\delta.exe',
    };
    const probe = (candidate: string) => existing[candidate];
    const searchPath = '.;relative;C:\\Repo\\node_modules\\.bin;C:\\Shims;C:\\Tools;"C:\\Program Files\\delta";D:\\bin';
    // The folder compares without regard to case, as Windows paths do.
    const folders = ['c:\\repo'];
    const trusted = trustedSearchPath({ Path: searchPath }, 'win32', folders);
    expect(trusted).toEqual(['C:\\Shims', 'C:\\Tools', 'C:\\Program Files\\delta', 'D:\\bin']);
    // The shim resolves into the folder, so the next one is taken.
    expect(findExecutable('delta', trusted, 'win32', folders, probe)).toBe('C:\\Program Files\\delta\\delta.exe');
    // `Path` is the name Windows gives the variable; `PATH` is read when it is the only one.
    expect(trustedSearchPath({ Path: 'D:\\bin', PATH: searchPath }, 'win32', folders)).toEqual(['D:\\bin']);
    expect(trustedSearchPath({ PATH: 'D:\\bin' }, 'win32', folders)).toEqual(['D:\\bin']);
    expect(trustedSearchPath({ PATH: '' }, 'win32', folders)).toEqual([]);
    // Nothing exists at these paths on the real file system: the lookup must not throw.
    expect(findExecutable('delta', ['C:\\Tools', 'C:\\Program Files\\delta'], 'win32', [])).toBeUndefined();

    const launch = resolvePager({
      env: { Path: searchPath, PATH: 'C:\\Repo\\node_modules\\.bin', SystemRoot: 'C:\\Windows' },
      platform: 'win32',
      isTTY: true,
      color: true,
      json: false,
      columns: 80,
      home: 'C:\\Users\\me',
      folder: 'C:\\Repo',
      probe,
    });
    expect(launch).toEqual({
      command: 'C:\\Program Files\\delta\\delta.exe',
      args: ['--navigate', '--line-numbers'],
      cwd: 'C:\\Users\\me',
      // One search path, whatever the case of the names it came under.
      env: { SystemRoot: 'C:\\Windows', Path: 'C:\\Shims;C:\\Tools;C:\\Program Files\\delta;D:\\bin' },
    });
    expect(
      resolvePager({
        ...launch!,
        env: {},
        platform: 'win32',
        isTTY: true,
        color: true,
        json: false,
        columns: 80,
        home: 'C:\\Repo\\home',
        folder: 'c:\\repo',
        probe,
      }),
    ).toBeUndefined();
  });
});
