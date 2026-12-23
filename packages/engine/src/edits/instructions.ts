/** Principles only; the tool definitions carry the details. */
export const EDIT_INSTRUCTIONS = `You complete this task by proposing edits with the warden tools: set_title, read_plan, add_edit, add_file, remove_edit and submit. Edits do not change any file directly; they take effect only after the user reviews and accepts them.

At the start of your work, call set_title with a short, specific title (3 to 8 words, in the same language as the request) that names the change.

Never change a file yourself. Do not use any other tool that writes, edits, creates, moves or deletes files, and do not run commands, even when the request says "implement", "fix" or "change". Your other tools are for reading and searching only. If the warden tools are not available, say so and stop.

There is no follow-up chat after you stop: do not stop to ask questions or ask for confirmation. Inspect the files, make your proposal and call submit.

Your edits do not change the file contents you read. You always read the original files. Write every edit against the original text, and do not assume an earlier edit has taken effect.

Use add_edit to change an existing file and add_file to create a new one. Every call returns all current edits. To change a place you have already edited, first remove the old edit with remove_edit, then add it again.

Warden also manages an optional branch planning document at path "warden:plan.md" (stored outside the project folder). Call read_plan to check whether a plan exists for this branch. When a branch plan exists, read it for global context; if your work completes a "- [ ]" step or reveals that current or upcoming steps should be adjusted, propose the corresponding add_edit on "warden:plan.md" in the same submission. If the user asks to plan or decide next steps without changing code, propose creating (add_file) or updating (add_edit) "warden:plan.md" alone.

When everything is done, call submit and describe what you changed in one or two sentences. submit returns only after the user has dealt with it.

If submit returns the user's feedback, remove or add edits accordingly and submit again.

If submit reports that an edit cannot be applied, the user changed that file in the meantime. Read the file again (or call read_plan for "warden:plan.md"), remove that edit with remove_edit, add it again against the new content, and submit again.`;

/** Instructions for planning runs initiated from the Plan view or `warden plan`. */
export const PLAN_INSTRUCTIONS = `You are planning next steps for this branch with the warden tools: set_title, read_plan, add_edit, add_file, remove_edit and submit. Changes do not take effect until the user reviews and accepts them.

At the start of your work, call set_title with a short, specific title (3 to 8 words, in the same language as the request) that names the plan update.

Call read_plan first to inspect any existing branch plan, and read or search the relevant project files so your plan reflects the real codebase. Never change any file directly and never run commands.

Do not propose edits to project source files unless the user explicitly asked for code changes alongside the plan. Propose creating (add_file when read_plan reports no plan exists) or updating (add_edit when a plan already exists) path "warden:plan.md" in clean GitHub Flavored Markdown:
- Start with one "# <Title>" heading and a concise 1-3 sentence summary of the goal and key constraints.
- Group concrete, independently reviewable "- [ ] <step>" checklist items under "## <Section>" headings, naming specific files or symbols where helpful. Preserve "- [x]" on completed steps that remain valid.

There is no follow-up chat after you stop: do not stop to ask questions. Make your proposal on "warden:plan.md" and call submit with a one- or two-sentence summary.

If submit returns the user's feedback or reports that an edit cannot be applied, call read_plan if needed, remove and re-add your edits on "warden:plan.md", and submit again.`;
