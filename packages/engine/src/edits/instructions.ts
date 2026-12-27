import { editSummary } from '@warden/shared';
import type { EditFailure, EditList } from '@warden/shared';

/** Principles only; the tool definitions carry the details. */
export const EDIT_INSTRUCTIONS = `You complete this task by proposing edits with the warden tools: set_title, read_plan, add_edit, add_file, remove_edit and submit. Edits do not change any file directly; they take effect only after the user reviews and accepts them.

At the start of your work, call set_title with a short, specific title (3 to 8 words, in the same language as the request) that names the change.

Never change a file yourself. Do not use any other tool that writes, edits, creates, moves or deletes files, and do not run commands, even when the request says "implement", "fix" or "change". Your other tools are for reading and searching only. If the warden tools are not available, say so and stop.

There is no follow-up chat after you stop: do not stop to ask questions or ask for confirmation. Inspect the files, make your proposal and call submit.

Your edits do not change the file contents you read. You always read the original files. Write every edit against the original text, and do not assume an earlier edit has taken effect.

Use add_edit to change an existing file and add_file to create a new one. Every call returns all current edits. To change a place you have already edited, first remove the old edit with remove_edit, then add it again.

Warden also manages an optional branch planning document at path "warden:plan.md" (stored outside the project folder). Call read_plan to check whether a plan exists for this branch. When a branch plan exists, read it for global context; if your work completes a "- [ ]" step or reveals that current or upcoming steps should be adjusted, propose the corresponding add_edit on "warden:plan.md" in the same submission. If the user asks to plan or decide next steps without changing code, propose creating (add_file) or updating (add_edit) "warden:plan.md" alone.

When everything is done, call submit and describe what you changed in one or two sentences. Calling submit saves your edits for the user to review and completes your turn; do not call any more tools after submit.

When a prompt begins with [Warden Revision Turn], your previously proposed edits are already pre-loaded in your edit list with their edit numbers preserved. Read any affected files again (or call read_plan for "warden:plan.md"), use remove_edit, add_edit and add_file to address the user's feedback or unmatched-edit errors against the current file contents, and call submit again.`;

/** Instructions for planning runs initiated from the Plan view or `warden plan`. */
export const PLAN_INSTRUCTIONS = `You are planning next steps for this branch with the warden tools: set_title, read_plan, add_edit, add_file, remove_edit and submit. Changes do not take effect until the user reviews and accepts them.

At the start of your work, call set_title with a short, specific title (3 to 8 words, in the same language as the request) that names the plan update.

Call read_plan first to inspect any existing branch plan, and read or search the relevant project files so your plan reflects the real codebase. Never change any file directly and never run commands.

Do not propose edits to project source files unless the user explicitly asked for code changes alongside the plan. Propose creating (add_file when read_plan reports no plan exists) or updating (add_edit when a plan already exists) path "warden:plan.md" in clean GitHub Flavored Markdown:
- Start with one "# <Title>" heading and a concise 1-3 sentence summary of the goal and key constraints.
- Group concrete, independently reviewable "- [ ] <step>" checklist items under "## <Section>" headings, naming specific files or symbols where helpful. Preserve "- [x]" on completed steps that remain valid.

There is no follow-up chat after you stop: do not stop to ask questions. Make your proposal on "warden:plan.md" and call submit with a one- or two-sentence summary. Calling submit saves your proposal for review and completes your turn; do not call any more tools after submit.

When a prompt begins with [Warden Revision Turn], your previous edits on "warden:plan.md" are already pre-loaded in your edit list. Call read_plan if needed, remove and re-add your edits on "warden:plan.md" to address the user's feedback or unmatched-edit errors, and call submit again.`;

export interface RevisionPromptInput {
  originalPrompt: string;
  previousSummary?: string;
  currentList: EditList;
  comment?: string;
  failures?: readonly EditFailure[];
}

const MAX_RECORD_PREVIEW_CHARS = 1_600;
const MAX_TOTAL_RECORDS_CHARS = 24_000;

function clipPreview(text: string, limit = MAX_RECORD_PREVIEW_CHARS): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}\n… (${text.length - limit} more characters)`;
}

function formatPreloadedEdits(list: EditList): string {
  if (list.records.length === 0) return 'No edits.';
  const blocks: string[] = [];
  let total = 0;
  for (const record of list.records) {
    let block: string;
    if (record.kind === 'file') {
      block = `#${record.id} ${record.path} (new file)\ncontent:\n${clipPreview(record.content)}`;
    } else {
      block = `#${record.id} ${record.path} (edit)\nold_text:\n${clipPreview(record.oldText)}\nnew_text:\n${clipPreview(record.newText)}`;
    }
    if (total + block.length > MAX_TOTAL_RECORDS_CHARS && blocks.length > 0) {
      blocks.push(`… (${list.records.length - blocks.length} more edit records; summary:\n${editSummary(list)})`);
      break;
    }
    blocks.push(block);
    total += block.length;
  }
  return blocks.join('\n\n');
}

/**
 * Builds the prompt for a stateless revision turn when a user comments on a persisted submission
 * or when disk changes cause an edit to stop matching. The candidate's existing `EditList` remains
 * pre-loaded in `EditSession`, so the model can incrementally `remove_edit` and `add_edit`.
 */
export function buildRevisionPrompt(input: RevisionPromptInput): string {
  const sections: string[] = ['[Warden Revision Turn]', `Original task request:\n${input.originalPrompt.trim()}`];

  if (input.previousSummary?.trim()) {
    sections.push(`Previous submission summary:\n${input.previousSummary.trim()}`);
  }

  if (input.failures && input.failures.length > 0) {
    const lines = input.failures.map((row) => `Edit #${row.id} cannot be applied: ${row.reason}.`).join('\n');
    sections.push(
      `Nothing was applied. The user changed files after you read them.\n${lines}\nRead each affected file again (or call read_plan for "warden:plan.md"), remove those edits with remove_edit, add them against the new content, then submit again.`,
    );
  }

  if (input.comment?.trim()) {
    sections.push(`The user did not accept these edits. Their feedback:\n${input.comment.trim()}`);
  }

  sections.push(
    `Current edits pre-loaded in your edit list (edit numbers are preserved; use remove_edit, add_edit or add_file to update them, then call submit):\n${editSummary(input.currentList)}\n\nDetailed current edit records:\n${formatPreloadedEdits(input.currentList)}`,
  );

  return sections.join('\n\n');
}
