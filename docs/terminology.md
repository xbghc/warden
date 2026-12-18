# Terminology

This is the naming contract for Warden's interface, documentation and new code. The
[workflow](workflow.md) defines behavior. Warden-owned interface copy uses English. Task titles,
paths, agent-provided text and file content keep their original language and spelling.

| Term | Meaning and boundary |
| --- | --- |
| Folder / the user's folder | The first VS Code workspace folder. The agent reads it and accepted edits are written to it. Warden makes no copy of it. |
| Task | A title, the channel it was created on, the branch checked out then and a status: open or applied. Order is the user's arrangement only. |
| Workbench | The native sidebar view that lists tasks. Not a directory or a lifecycle object. |
| Agent | The model-driven tool on the other side of Task Chat. It proposes edits and never applies them. |
| Channel | How a task reaches its model: `acp` (an ACP agent process) or `anthropic` (the Messages API). Fixed when the task is created. |
| Edit | One exact replacement in one file: path, original text, new text. Always written against the user's file. |
| New file | A path and the complete content of a file that does not exist yet. |
| Edit list | A task's numbered edits and new files. Numbers are never reused. |
| Submission | The edit list as the agent handed it over with `submit`, waiting for one decision. |
| Review | Reading a submission as native diffs of the current file against the proposed content. |
| Accept / Reject | The user's decision on a whole submission. Accept applies it; Reject returns a comment to the agent. |
| Apply | Matching every edit again in the current files and writing all of them, or none. Only an accepted submission is applied. |
| Applied | The status of a task whose submission was applied. The task is finished. |
| Task Chat | The conversation view for one task, in the Secondary Side Bar or an editor. |
| Profile | A named ACP agent command in `warden.acpAgents`. |
| Workbench connection | The ACP connection Warden opens at startup to verify the agent. It carries no task. |

Avoid: *workspace* for anything other than VS Code's own concept, *patch* or *diff* for an edit
(a diff is what the review editor shows), *merge* for applying, and *commit* for anything Warden
does. Commit keeps its Git meaning and is the user's action.

Error codes are lower_snake_case and pass through the host unchanged: task store codes such as
`task_not_found`, `invalid_title`, `state_invalid`, `operation_locked`, and edit codes such as
`no_match`, `ambiguous_match`, `overlap`, `file_exists`, `retry_limit`, `pending_review`.
