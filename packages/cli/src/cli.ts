import { runCli } from './runner.js';

void runCli(process.argv.slice(2), {
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  ...(process.argv[1] ? { entryArgs: [...process.execArgv, process.argv[1]] } : {}),
}).then((code) => {
  process.exitCode = code;
});
