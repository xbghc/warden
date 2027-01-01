import path from 'node:path';
import type { CliAgentChannel } from './config.js';

export type CliCommand =
  | { kind: 'help' }
  | { kind: 'version' }
  | { kind: 'run'; prompt: string; title?: string }
  | { kind: 'todo'; target: string; title?: string }
  | { kind: 'todos'; subpath?: string }
  | { kind: 'list' }
  | { kind: 'plan'; file: string; start?: string }
  | { kind: 'diff'; taskId?: string; runSelector?: string }
  | { kind: 'accept'; taskId?: string; runSelector?: string }
  | { kind: 'reject'; taskId?: string; runSelector?: string }
  | {
      kind: 'comment';
      taskId: string;
      body: string;
      runSelector?: string;
      file?: string;
      startLine?: number;
      endLine?: number;
      side?: 'current' | 'proposed';
    }
  | { kind: 'stop'; taskId?: string; runSelector?: string }
  | { kind: 'delete'; taskId: string }
  | { kind: 'move-branch'; taskId: string }
  | { kind: 'check' }
  | { kind: 'rpc' }
  | { kind: 'worker'; taskId: string; runId: string; token: string };

export interface ParsedCliArgs {
  cwd: string;
  configPath?: string;
  channel?: CliAgentChannel;
  profileId?: string;
  providerId?: string;
  model?: string;
  multi: boolean;
  wait: boolean;
  json: boolean;
  color: boolean;
  command: CliCommand;
}

export function formatUsage(): string {
  return `warden — review agent-proposed edits before anything touches your files

Usage:
  warden [options] "<task description>"
  warden run [options] "<task description>"
  warden todo [options] <file:line>
  warden plan [options] <file.d2> [--start <step>]
  warden diff [options] [<task-id>]
  warden accept [options] [<task-id>]
  warden reject [options] [<task-id>]
  warden comment [options] <task-id> "<feedback>"
  warden stop [options] [<task-id>]
  warden list [options]
  warden move-branch [options] <task-id>
  warden delete [options] <task-id>
  warden todos [options] [path]
  warden check [options]
  warden rpc [options]

Options:
  -C, --cwd <dir>          Project folder to work in (default: current directory)
      --config <file>      User configuration file (default: ~/.config/warden/config.jsonc,
                           falling back to global VS Code User settings)
      --channel <kind>     Agent channel for this command: acp or api (alias: anthropic)
  -p, --profile <name>     Named ACP agent profile from acpAgents
  -P, --provider <id>      Named API model provider from modelProviders (implies --channel api)
  -m, --model <id>         Model ID when using an API provider
  -M, --multi              Launch all candidate slots configured in multiRunAgents
  -w, --wait               Wait for the agent turn to finish submitting before exiting
      --run <id|label>     Target Multi-Run candidate (e.g. run-1, 1, or slot label)
      --start <step>       With 'warden plan': start the task for one step
      --file <path>        With 'warden comment': target file path for an inline comment
      --line <n[-m]>       With 'warden comment': 1-based line or line range (e.g. 12 or 12-18)
      --side <side>        With 'warden comment': proposed (default) or current
      --title <text>       Explicit single-line task title (1–200 characters)
      --json               Format output as JSON
      --no-color           Disable ANSI colors
  -h, --help               Show this help
  -v, --version            Print version
`;
}

function parseChannelValue(value: string): CliAgentChannel {
  if (value === 'acp') return 'acp';
  if (value === 'anthropic' || value === 'api') return 'anthropic';
  throw new Error(`Invalid --channel "${value}". Expected "acp", "api" or "anthropic".`);
}

function parseLineRange(raw: string): { startLine: number; endLine: number } {
  const match = /^([1-9]\d*)(?:-([1-9]\d*))?$/.exec(raw.trim());
  if (!match) throw new Error(`Invalid --line "${raw}". Expected a 1-based line or range (e.g. 12 or 12-18).`);
  const startLine = Number(match[1]);
  const endLine = match[2] ? Number(match[2]) : startLine;
  if (endLine < startLine) throw new Error(`Invalid --line "${raw}": end line must be >= start line.`);
  return { startLine, endLine };
}

function parseSideValue(raw: string): 'current' | 'proposed' {
  if (raw === 'current' || raw === 'proposed') return raw;
  throw new Error(`Invalid --side "${raw}". Expected "proposed" or "current".`);
}

export function parseCliArgs(argv: readonly string[], baseCwd = process.cwd(), defaultColor = true): ParsedCliArgs {
  let cwd = baseCwd;
  let configPath: string | undefined;
  let channel: CliAgentChannel | undefined;
  let profileId: string | undefined;
  let providerId: string | undefined;
  let model: string | undefined;
  let title: string | undefined;
  let runSelector: string | undefined;
  let commentFile: string | undefined;
  let commentRange: { startLine: number; endLine: number } | undefined;
  let commentSide: 'current' | 'proposed' | undefined;
  let startStep: string | undefined;
  let workerTask: string | undefined;
  let workerToken: string | undefined;
  let multi = false;
  let wait = false;
  let json = false;
  let color = defaultColor;
  let help = false;
  let version = false;
  const positional: string[] = [];

  const takeValue = (flag: string, index: number): [string, number] => {
    const next = argv[index + 1];
    if (next === undefined || next === '') throw new Error(`${flag} requires a value.`);
    return [next, index + 1];
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '-v' || arg === '--version') {
      version = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '-M' || arg === '--multi') {
      multi = true;
    } else if (arg === '-w' || arg === '--wait') {
      wait = true;
    } else if (arg === '--no-color') {
      color = false;
    } else if (arg === '--color') {
      color = true;
    } else if (arg === '-C' || arg === '--cwd') {
      const [val, next] = takeValue(arg, i);
      cwd = path.resolve(baseCwd, val);
      i = next;
    } else if (arg.startsWith('--cwd=')) {
      const val = arg.slice('--cwd='.length);
      if (!val) throw new Error('--cwd requires a value.');
      cwd = path.resolve(baseCwd, val);
    } else if (arg === '--config') {
      const [val, next] = takeValue(arg, i);
      configPath = path.resolve(baseCwd, val);
      i = next;
    } else if (arg.startsWith('--config=')) {
      const val = arg.slice('--config='.length);
      if (!val) throw new Error('--config requires a value.');
      configPath = path.resolve(baseCwd, val);
    } else if (arg === '--channel' || arg === '--agent') {
      const [val, next] = takeValue(arg, i);
      channel = parseChannelValue(val);
      i = next;
    } else if (arg.startsWith('--channel=') || arg.startsWith('--agent=')) {
      const val = arg.slice(arg.indexOf('=') + 1);
      channel = parseChannelValue(val);
    } else if (arg === '-p' || arg === '--profile') {
      const [val, next] = takeValue(arg, i);
      profileId = val;
      i = next;
    } else if (arg.startsWith('--profile=')) {
      const val = arg.slice('--profile='.length);
      if (!val) throw new Error('--profile requires a value.');
      profileId = val;
    } else if (arg === '-P' || arg === '--provider') {
      const [val, next] = takeValue(arg, i);
      providerId = val.trim();
      if (!providerId) throw new Error('--provider requires a value.');
      i = next;
    } else if (arg.startsWith('--provider=')) {
      const val = arg.slice('--provider='.length).trim();
      if (!val) throw new Error('--provider requires a value.');
      providerId = val;
    } else if (arg === '-m' || arg === '--model') {
      const [val, next] = takeValue(arg, i);
      model = val;
      i = next;
    } else if (arg.startsWith('--model=')) {
      const val = arg.slice('--model='.length);
      if (!val) throw new Error('--model requires a value.');
      model = val;
    } else if (arg === '--title') {
      const [val, next] = takeValue(arg, i);
      title = val;
      i = next;
    } else if (arg.startsWith('--title=')) {
      const val = arg.slice('--title='.length);
      if (!val) throw new Error('--title requires a value.');
      title = val;
    } else if (arg === '--run') {
      const [val, next] = takeValue(arg, i);
      runSelector = val.trim();
      i = next;
    } else if (arg.startsWith('--run=')) {
      const val = arg.slice('--run='.length).trim();
      if (!val) throw new Error('--run requires a value.');
      runSelector = val;
    } else if (arg === '--start') {
      const [val, next] = takeValue(arg, i);
      startStep = val.trim();
      i = next;
    } else if (arg.startsWith('--start=')) {
      startStep = arg.slice('--start='.length).trim();
      if (!startStep) throw new Error('--start requires a value.');
    } else if (arg === '--file') {
      const [val, next] = takeValue(arg, i);
      commentFile = val.trim();
      i = next;
    } else if (arg.startsWith('--file=')) {
      const val = arg.slice('--file='.length).trim();
      if (!val) throw new Error('--file requires a value.');
      commentFile = val;
    } else if (arg === '--line') {
      const [val, next] = takeValue(arg, i);
      commentRange = parseLineRange(val);
      i = next;
    } else if (arg.startsWith('--line=')) {
      commentRange = parseLineRange(arg.slice('--line='.length));
    } else if (arg === '--side') {
      const [val, next] = takeValue(arg, i);
      commentSide = parseSideValue(val.trim());
      i = next;
    } else if (arg.startsWith('--side=')) {
      commentSide = parseSideValue(arg.slice('--side='.length).trim());
    } else if (arg === '--task') {
      const [val, next] = takeValue(arg, i);
      workerTask = val.trim();
      i = next;
    } else if (arg === '--token') {
      const [val, next] = takeValue(arg, i);
      workerToken = val.trim();
      i = next;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  if (providerId && channel === 'acp') {
    throw new Error('--provider cannot be combined with --channel acp.');
  }
  const effectiveChannel = channel ?? (providerId ? 'anthropic' : undefined);

  const base = {
    cwd,
    ...(configPath ? { configPath } : {}),
    ...(effectiveChannel ? { channel: effectiveChannel } : {}),
    ...(profileId ? { profileId } : {}),
    ...(providerId ? { providerId } : {}),
    ...(model ? { model } : {}),
    multi,
    wait,
    json,
    color,
  };

  if (version) return { ...base, command: { kind: 'version' } };
  if (help || positional.length === 0) return { ...base, command: { kind: 'help' } };

  if ((commentFile || commentRange || commentSide) && positional[0] !== 'comment') {
    throw new Error('--file, --line and --side are only valid with "warden comment".');
  }

  if (startStep !== undefined && positional[0] !== 'plan') throw new Error('--start is only valid with "warden plan".');

  const [first, ...rest] = positional;
  switch (first) {
    case '__worker': {
      if (!workerTask || !runSelector || !workerToken) {
        throw new Error('Internal worker requires --task, --run and --token.');
      }
      return { ...base, command: { kind: 'worker', taskId: workerTask, runId: runSelector, token: workerToken } };
    }
    case 'help':
      return { ...base, command: { kind: 'help' } };
    case 'version':
      return { ...base, command: { kind: 'version' } };
    case 'check':
    case 'agents':
      if (rest.length > 0) throw new Error(`Unexpected arguments for "${first}": ${rest.join(' ')}`);
      return { ...base, command: { kind: 'check' } };
    case 'rpc':
      if (rest.length > 0) throw new Error(`Unexpected arguments for "rpc": ${rest.join(' ')}`);
      return { ...base, command: { kind: 'rpc' } };
    case 'list':
    case 'ls':
      if (rest.length > 0) throw new Error(`Unexpected arguments for "${first}": ${rest.join(' ')}`);
      return { ...base, command: { kind: 'list' } };
    case 'plan': {
      if (rest.length !== 1 || !rest[0]?.trim()) throw new Error('Usage: warden plan <file.d2> [--start <step>]');
      return { ...base, command: { kind: 'plan', file: rest[0].trim(), ...(startStep !== undefined ? { start: startStep } : {}) } };
    }
    case 'diff':
    case 'show':
    case 'status': {
      if (rest.length > 1) throw new Error(`Usage: warden ${first} [<task-id>] [--run <id>]`);
      return {
        ...base,
        command: {
          kind: 'diff',
          ...(rest[0]?.trim() ? { taskId: rest[0].trim() } : {}),
          ...(runSelector ? { runSelector } : {}),
        },
      };
    }
    case 'accept':
    case 'apply': {
      if (rest.length > 1) throw new Error(`Usage: warden ${first} [<task-id>] [--run <id>]`);
      return {
        ...base,
        command: {
          kind: 'accept',
          ...(rest[0]?.trim() ? { taskId: rest[0].trim() } : {}),
          ...(runSelector ? { runSelector } : {}),
        },
      };
    }
    case 'reject':
    case 'discard': {
      if (rest.length > 1) throw new Error(`Usage: warden ${first} [<task-id>] [--run <id>]`);
      return {
        ...base,
        command: {
          kind: 'reject',
          ...(rest[0]?.trim() ? { taskId: rest[0].trim() } : {}),
          ...(runSelector ? { runSelector } : {}),
        },
      };
    }
    case 'comment': {
      if (rest.length < 2 || !rest[0]?.trim()) {
        throw new Error('Usage: warden comment <task-id> "<feedback>" [--run <id>] [--file <path> --line <n[-m]>]');
      }
      const body = rest.slice(1).join(' ').trim();
      if (!body) throw new Error('Enter a non-empty review comment.');
      if ((commentRange || commentSide) && !commentFile) {
        throw new Error('--line and --side require --file <path>.');
      }
      return {
        ...base,
        command: {
          kind: 'comment',
          taskId: rest[0].trim(),
          body,
          ...(runSelector ? { runSelector } : {}),
          ...(commentFile ? { file: commentFile } : {}),
          ...(commentRange ? { startLine: commentRange.startLine, endLine: commentRange.endLine } : {}),
          ...(commentSide ? { side: commentSide } : {}),
        },
      };
    }
    case 'stop': {
      if (rest.length > 1) throw new Error('Usage: warden stop [<task-id>] [--run <id>]');
      return {
        ...base,
        command: {
          kind: 'stop',
          ...(rest[0]?.trim() ? { taskId: rest[0].trim() } : {}),
          ...(runSelector ? { runSelector } : {}),
        },
      };
    }
    case 'delete':
    case 'rm': {
      if (rest.length !== 1 || !rest[0]?.trim()) throw new Error(`Usage: warden ${first} <task-id>`);
      return { ...base, command: { kind: 'delete', taskId: rest[0].trim() } };
    }
    case 'move-branch': {
      if (rest.length !== 1 || !rest[0]?.trim()) throw new Error('Usage: warden move-branch <task-id>');
      return { ...base, command: { kind: 'move-branch', taskId: rest[0].trim() } };
    }
    case 'todos': {
      if (rest.length > 1) throw new Error('Usage: warden todos [path]');
      return { ...base, command: { kind: 'todos', ...(rest[0] ? { subpath: rest[0] } : {}) } };
    }
    case 'todo': {
      if (rest.length !== 1 || !rest[0]?.trim()) throw new Error('Usage: warden todo <file:line>');
      return { ...base, command: { kind: 'todo', target: rest[0].trim(), ...(title ? { title } : {}) } };
    }
    case 'run': {
      const prompt = rest.join(' ').trim();
      if (!prompt) throw new Error('Usage: warden run "<task description>"');
      return { ...base, command: { kind: 'run', prompt, ...(title ? { title } : {}) } };
    }
    default: {
      const prompt = positional.join(' ').trim();
      if (!prompt) throw new Error('Enter a non-empty task description.');
      return { ...base, command: { kind: 'run', prompt, ...(title ? { title } : {}) } };
    }
  }
}
