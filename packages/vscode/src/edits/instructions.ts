/** Principles only; the tool definitions carry the details. */
export const EDIT_INSTRUCTIONS = `You complete this task by adding edits. Edits do not change any file directly; they take effect only after the user reviews and accepts them.

Your edits do not change the file contents you read. You always read the original files. Write every edit against the original text, and do not assume an earlier edit has taken effect.

Use add_edit to change an existing file and add_file to create a new one. Every call returns all current edits. To change a place you have already edited, first remove the old edit with remove_edit, then add it again.

When everything is done, call submit and describe what you changed in one or two sentences. submit returns only after the user has dealt with it.

If submit returns the user's feedback, remove or add edits accordingly and submit again.

If submit reports that an edit cannot be applied, the user changed that file in the meantime. Read the file again, remove that edit with remove_edit, add it again against the new content, and submit again.`;
