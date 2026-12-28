import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runCli } from './runner.js';

function buildSafeWorkerEntryArgs(execArgv: readonly string[], entryScript: string, startupCwd: string): string[] {
  const safe: string[] = [];
  const flagsWithPathValue = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '--env-file', '--env-file-if-exists']);
  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i]!;
    if (arg.startsWith('--inspect') || arg.startsWith('--debug')) {
      continue;
    }
    if (flagsWithPathValue.has(arg)) {
      const next = execArgv[i + 1];
      if (next !== undefined) {
        let resolvedNext = next;
        if (next.startsWith('./') || next.startsWith('../')) {
          const abs = path.resolve(startupCwd, next);
          resolvedNext = arg === '--import' || arg.includes('loader') ? pathToFileURL(abs).href : abs;
        }
        safe.push(arg, resolvedNext);
        i++;
      }
      continue;
    }
    const eqIdx = arg.indexOf('=');
    if (eqIdx > 0) {
      const flag = arg.slice(0, eqIdx);
      const val = arg.slice(eqIdx + 1);
      if (flagsWithPathValue.has(flag) && (val.startsWith('./') || val.startsWith('../'))) {
        const abs = path.resolve(startupCwd, val);
        const resolvedVal = flag === '--import' || flag.includes('loader') ? pathToFileURL(abs).href : abs;
        safe.push(`${flag}=${resolvedVal}`);
        continue;
      }
    }
    safe.push(arg);
  }
  safe.push(path.resolve(startupCwd, entryScript));
  return safe;
}

const startupCwd = process.cwd();
void runCli(process.argv.slice(2), {
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  cwd: startupCwd,
  isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  ...(process.argv[1] ? { entryArgs: buildSafeWorkerEntryArgs(process.execArgv, process.argv[1], startupCwd) } : {}),
}).then((code) => {
  process.exitCode = code;
});
