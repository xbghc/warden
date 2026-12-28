// Runs the Messages API edit agent from a terminal, with the same stateless tools as the workbench:
//   node --import tsx scripts/edit-agent.ts <folder> [model]
// Credentials come from ANTHROPIC_API_KEY or an `ant auth login` profile.
import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import Anthropic from '@anthropic-ai/sdk';
import { EditAgent, EditSession, PlanStore, applyEditList, buildRevisionPrompt, checkedOut, fileEditStore } from '@warden/engine';
import type { EditSubmission } from '@warden/engine';

const [folder, model = 'claude-haiku-5-5'] = process.argv.slice(2);
if (!folder) {
  console.error('Usage: node --import tsx scripts/edit-agent.ts <folder> [model]');
  process.exit(2);
}
const root = path.resolve(folder);
const cacheBase = path.join(os.homedir(), '.cache', 'warden');
const folderKey = createHash('sha256').update(root).digest('hex').slice(0, 16);
const editsFile = path.join(cacheBase, 'edits', `${folderKey}.json`);
const plans = new PlanStore(root, path.join(cacheBase, 'data', folderKey));
const terminal = createInterface({ input: process.stdin, output: process.stdout });
const indent = (text: string, mark: string) =>
  text
    .split('\n')
    .map((line) => `${mark} ${line}`)
    .join('\n');

const initialPrompt = (await terminal.question('\nTask> ').catch(() => '')).trim();
if (!initialPrompt) {
  terminal.close();
  process.exit(0);
}

await rm(editsFile, { force: true }).catch(() => undefined);
let nextPrompt = initialPrompt;
let previousSummary: string | undefined;

for (;;) {
  const { branch } = await checkedOut(root);
  const planFile = plans.filePath(branch);
  let latestSubmission: EditSubmission | undefined;
  const session = new EditSession({
    root,
    planFile,
    store: fileEditStore(editsFile),
    submitted(submission) {
      latestSubmission = submission;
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

  await agent.send(nextPrompt, new AbortController().signal);
  if (!latestSubmission) {
    console.log('\nAgent finished without submitting edits.');
    break;
  }

  console.log(`\n\n=== Submitted: ${latestSubmission.summary}`);
  for (const row of latestSubmission.records) {
    console.log(`\n#${row.id} ${row.path}${row.kind === 'file' ? ' (new file)' : ''}`);
    if (row.kind === 'edit') console.log(indent(row.oldText, '-'));
    console.log(indent(row.kind === 'edit' ? row.newText : row.content, '+'));
  }

  let answer = '';
  let eof = false;
  while (!answer) {
    const raw = await terminal.question('\nType y to accept, r to reject, or feedback to revise: ').catch(() => undefined);
    if (raw === undefined) {
      eof = true;
      break;
    }
    answer = raw.trim();
  }
  if (eof) break;

  if (answer.toLowerCase() === 'r') {
    await rm(editsFile, { force: true }).catch(() => undefined);
    console.log('\nRejected.');
    break;
  }
  if (answer.toLowerCase() === 'y') {
    const list = session.snapshot().list;
    const outcome = await applyEditList(root, list, { planFile });
    if (outcome.ok) {
      await rm(editsFile, { force: true }).catch(() => undefined);
      console.log(`\nApplied (${outcome.written.length} file(s) written).`);
      break;
    }
    previousSummary = latestSubmission.summary;
    nextPrompt = buildRevisionPrompt({
      originalPrompt: initialPrompt,
      previousSummary,
      currentList: list,
      failures: outcome.failures,
    });
    continue;
  }
  previousSummary = latestSubmission.summary;
  nextPrompt = buildRevisionPrompt({
    originalPrompt: initialPrompt,
    previousSummary,
    currentList: session.snapshot().list,
    comment: answer,
  });
}

terminal.close();
