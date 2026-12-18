// Runs the Messages API edit agent from a terminal, with the same loop and tools as the workbench:
//   node --import tsx scripts/edit-agent.ts <folder> [model]
// Credentials come from ANTHROPIC_API_KEY or an `ant auth login` profile.
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import Anthropic from '@anthropic-ai/sdk';
import { EditAgent } from '../packages/vscode/src/edits/agent.js';
import { EditSession, fileEditStore } from '../packages/vscode/src/edits/session.js';

const [folder, model = 'claude-haiku-5-5'] = process.argv.slice(2);
if (!folder) {
  console.error('Usage: node --import tsx scripts/edit-agent.ts <folder> [model]');
  process.exit(2);
}
const root = path.resolve(folder);
const terminal = createInterface({ input: process.stdin, output: process.stdout });
const indent = (text: string, mark: string) =>
  text
    .split('\n')
    .map((line) => `${mark} ${line}`)
    .join('\n');
let applied = false;

const session = new EditSession({
  root,
  store: fileEditStore(path.join(os.homedir(), '.cache', 'warden', 'edits', `${createHash('sha256').update(root).digest('hex').slice(0, 16)}.json`)),
  async review(submission) {
    console.log(`\n\n=== Submitted: ${submission.summary}`);
    for (const row of submission.records) {
      console.log(`\n#${row.id} ${row.path}${row.kind === 'file' ? ' (new file)' : ''}`);
      if (row.kind === 'edit') console.log(indent(row.oldText, '-'));
      console.log(indent(row.kind === 'edit' ? row.newText : row.content, '+'));
    }
    const answer = (await terminal.question('\nType y to accept, or your feedback to reject: ')).trim();
    return answer.toLowerCase() === 'y' ? { decision: 'accept' } : { decision: 'reject', comment: answer || 'Rejected without comment.' };
  },
  applied() {
    applied = true;
  },
});
const agent = new EditAgent({
  client: new Anthropic(),
  model,
  root,
  session,
  onText: (delta) => process.stdout.write(delta),
  onTool: ({ name, input, result }) => {
    const target = (input as { path?: string; id?: number } | null)?.path ?? (input as { id?: number } | null)?.id ?? '';
    console.log(`\n[${name} ${target}]${result.isError ? ` ${result.text}` : ''}`);
  },
});

while (!applied) {
  const message = (await terminal.question('\n> ')).trim();
  if (!message) break;
  try {
    await agent.send(message, new AbortController().signal);
  } catch (error) {
    console.error(`\n${error instanceof Error ? error.message : String(error)}`);
  }
}
if (applied) console.log('\nApplied. The task is finished.');
terminal.close();
