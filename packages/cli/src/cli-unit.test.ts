import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseCliArgs } from './args.js';
import { loadCliConfig, parseJsonc, resolveAcpProfile } from './config.js';
import { formatSubmissionReview, formatUnifiedDiff } from './diff.js';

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
    expect(parseCliArgs(['plan'], cwd, false).command).toEqual({
      kind: 'plan',
    });
    expect(parseCliArgs(['plan', '--json'], cwd, false)).toMatchObject({
      json: true,
      command: { kind: 'plan' },
    });
    expect(parseCliArgs(['plan', '--title', 'Auth roadmap', 'Design', 'OAuth', 'rollout'], cwd, false).command).toEqual({
      kind: 'plan',
      prompt: 'Design OAuth rollout',
      title: 'Auth roadmap',
    });
    expect(parseCliArgs(['plan', '--clear'], cwd, false).command).toEqual({
      kind: 'plan',
      clear: true,
    });
    expect(parseCliArgs(['plan', '--step', '2'], cwd, false).command).toEqual({
      kind: 'plan',
      step: 2,
    });
    expect(parseCliArgs(['plan', '--step=3'], cwd, false).command).toEqual({
      kind: 'plan',
      step: 3,
    });
    expect(() => parseCliArgs(['--clear', 'run', 'task'], cwd, false)).toThrow(/only valid with "warden plan"/);
    expect(() => parseCliArgs(['--step', '1', 'run', 'task'], cwd, false)).toThrow(/only valid with "warden plan"/);
    expect(() => parseCliArgs(['--file', 'src/a.ts', 'run', 'task'], cwd, false)).toThrow(/only valid with "warden comment"/);
    expect(() => parseCliArgs(['comment', '--line', '5', 'a1b2', 'fix'], cwd, false)).toThrow(/require --file/);
    expect(() => parseCliArgs(['plan', '--clear', 'Design rollout'], cwd, false)).toThrow(/Cannot combine --clear/);
    expect(() => parseCliArgs(['plan', '--clear', '--step', '1'], cwd, false)).toThrow(/Cannot combine --clear/);
    expect(() => parseCliArgs(['plan', '--step', '1', 'Design rollout'], cwd, false)).toThrow(/Cannot combine --step/);
    expect(() => parseCliArgs(['plan', '--step', '0'], cwd, false)).toThrow(/positive 1-based step number/);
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

    const added = formatUnifiedDiff('notes/new.txt', undefined, 'hello\nworld\n');
    expect(added).toContain('(new file)');
    expect(added).toContain('--- /dev/null');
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
    expect(stale).toContain('src/math.ts: preview unavailable until stale edits are repaired.');

    const planReview = formatSubmissionReview(
      {
        files: [{ path: 'warden:plan.md', absolute: '/xdg/warden/plans/abc/main.md', proposed: '# Plan\n- [ ] Step 1\n' }],
        failures: [],
      },
      { id: 'sub-plan', summary: 'Create branch plan', records: [] },
      { branch: 'main' },
    );
    expect(planReview).toContain('diff --warden a/Plan (main) b/Plan (main) (new file)');
    expect(planReview).toContain('+# Plan');
  });
});
