import path from 'node:path';
import type { CliAgentChannel } from './config.js';

export type CliCommand =
  | { kind: 'help' }
  | { kind: 'version' }
  | { kind: 'run'; prompt: string; title?: string }
  | { kind: 'plan'; prompt?: string; title?: string; clear?: boolean; step?: number }
  | { kind: 'todo'; target: string; title?: string }
  | { kind: 'todos'; subpath?: string }
  | { kind: 'list' }
  | { kind: 'delete'; taskId: string }
  | { kind: 'move-branch'; taskId: string }
  | { kind: 'check' }
  | { kind: 'rpc' };

export interface ParsedCliArgs {
  cwd: string;
  configPath?: string;
  channel?: CliAgentChannel;
  profileId?: string;
  model?: string;
  multi: boolean;
  json: boolean;
  color: boolean;
  command: CliCommand;
}

export function formatUsage(): string {
  return `warden — review agent-proposed edits before anything touches your files

Usage:
  warden [options] "<task description>"
  warden run [options] "<task description>"
  warden plan [options] ["<plan prompt>"]
  warden todo [options] <file:line>
  warden todos [options] [path]
  warden check [options]
  warden list [options]
  warden move-branch [options] <task-id>
  warden delete [options] <task-id>
  warden rpc [options]

Options:
  -C, --cwd <dir>          Project folder to work in (default: current directory)
      --config <file>      User configuration file (default: ~/.config/warden/config.json,
                           falling back to global VS Code User settings)
      --channel <kind>     Agent channel for this command: acp or anthropic
  -p, --profile <name>     Named ACP agent profile from acpAgents
  -m, --model <id>         Anthropic model ID when using --channel anthropic
  -M, --multi              Launch all candidate slots configured in multiRunAgents
      --title <text>       Explicit single-line task title (1–200 characters)
      --step <n>           With 'warden plan': run step #n (1-based) from the branch plan
      --clear              With 'warden plan': clear the current branch plan
      --json               Format list, plan, todos and check output as JSON
      --no-color           Disable ANSI colors
  -h, --help               Show this help
  -v, --version            Print version
`;
}

function parseChannelValue(value: string): CliAgentChannel {
  if (value === 'acp' || value === 'anthropic') return value;
  throw new Error(`Invalid --channel "${value}". Expected "acp" or "anthropic".`);
}

export function parseCliArgs(argv: readonly string[], baseCwd = process.cwd(), defaultColor = true): ParsedCliArgs {
  let cwd = baseCwd;
  let configPath: string | undefined;
  let channel: CliAgentChannel | undefined;
  let profileId: string | undefined;
  let model: string | undefined;
  let title: string | undefined;
  let clearPlan = false;
  let planStep: number | undefined;
  let multi = false;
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
    } else if (arg === '--clear') {
      clearPlan = true;
    } else if (arg === '--step') {
      const [val, next] = takeValue(arg, i);
      if (!/^[1-9]\d*$/.test(val)) throw new Error('--step requires a positive 1-based step number.');
      planStep = Number(val);
      i = next;
    } else if (arg.startsWith('--step=')) {
      const val = arg.slice('--step='.length);
      if (!/^[1-9]\d*$/.test(val)) throw new Error('--step requires a positive 1-based step number.');
      planStep = Number(val);
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  const base = {
    cwd,
    ...(configPath ? { configPath } : {}),
    ...(channel ? { channel } : {}),
    ...(profileId ? { profileId } : {}),
    ...(model ? { model } : {}),
    multi,
    json,
    color,
  };

  if (version) return { ...base, command: { kind: 'version' } };
  if (help || positional.length === 0) return { ...base, command: { kind: 'help' } };

  if ((clearPlan || planStep !== undefined) && positional[0] !== 'plan') {
    throw new Error('--clear and --step are only valid with "warden plan".');
  }

  const [first, ...rest] = positional;
  switch (first) {
    case 'help':
      return { ...base, command: { kind: 'help' } };
    case 'version':
      return { ...base, command: { kind: 'version' } };
    case 'plan': {
      const prompt = rest.join(' ').trim();
      if (clearPlan && (prompt || planStep !== undefined)) {
        throw new Error('Cannot combine --clear with a plan prompt or --step.');
      }
      if (planStep !== undefined && prompt) {
        throw new Error('Cannot combine --step with a plan prompt.');
      }
      return {
        ...base,
        command: {
          kind: 'plan',
          ...(prompt ? { prompt } : {}),
          ...(title ? { title } : {}),
          ...(clearPlan ? { clear: true } : {}),
          ...(planStep !== undefined ? { step: planStep } : {}),
        },
      };
    }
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
      return { ...base, command: { kind: 'run', prompt, ...(title ? { title } : {}) } };
    }
  }
}
