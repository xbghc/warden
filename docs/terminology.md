# Terminology

This is the naming contract for Warden's interface, documentation and new code. The
[workflow](workflow.md) defines behavior. Warden-owned interface copy uses English. Task titles,
paths, agent-provided text and file content keep their original language and spelling.

| Term | Meaning and boundary |
| --- | --- |
| Folder / the user's folder | The first VS Code workspace folder. The agent reads it and accepted edits are written to it. Warden makes no copy of it. |
| Task | A title, the channel it was created on, the branch checked out then and a status: open or applied. Order is the user's arrangement only. |
| Workbench | The sidebar view that lists tasks as structured cards. Not a directory or a lifecycle object. |
| Agent | The model-driven tool that runs a task. It proposes edits and never applies them. |
| Channel | How a task reaches its model: `acp` (an ACP agent process) or `anthropic` (the Messages API). Fixed when the task is created. |
| Edit | One exact replacement in one file: path, original text, new text. Always written against the user's file. |
| New file | A path and the complete content of a file that does not exist yet. |
| Edit list | A task's numbered edits and new files. Numbers are never reused. |
| Submission | The edit list as the agent persisted it with `submit`, waiting on disk for one decision across any front end. |
| Review | Reading a submission as native diffs of the current file against the proposed content. |
| Comment | The user's request for changes to a submission: an inline diff comment in VS Code or Neovim, or `warden comment` in the CLI. It keeps the saved edit list and starts a stateless revision turn. |
| Accept / Reject | The user's decision on a whole submission. Accept applies it directly from disk with zero model calls; Reject discards it with zero model calls. |
| Apply | Matching every edit again in the current files and writing all of them, or none. Only an accepted submission is applied. |
| Applied | The status of a task whose submission was applied. The task is finished. |
| Multi-Run / Candidate | Multi-Run starts every slot of `warden.multiRunAgents` in parallel for one task. Each is a candidate with its own agent session and edit list; accepting one discards the others. |
| Plan | A D2 file the user writes, whose boxes are steps and whose arrows are their order. Warden and the agent only read it. |
| Step | One shape with a box in a plan. The user can start a task for it. It has no status of its own beyond **done**. |
| Note | Words in a plan that D2 draws without a box. The agent reads them with the steps they concern; they are not work. |
| Done | The class `done`, which the user alone gives a step they consider finished. Not a task status: a task is applied, a step is done. |
| Profile | A named ACP agent entry in `warden.acpAgents`. |
| Workbench connection | The ACP connection Warden opens at startup to verify the agent and its configured session options. It carries no task. |

Avoid: *workspace* for anything other than VS Code's own concept, *patch* or *diff* for an edit
(a diff is what the review editor shows), *merge* for applying, and *commit* for anything Warden
does. Commit keeps its Git meaning and is the user's action.

Error codes are lower_snake_case and pass through the host unchanged: task store codes such as
`task_not_found`, `invalid_title`, `state_invalid`, `operation_locked`, and edit codes such as
`no_match`, `ambiguous_match`, `overlap`, `file_exists`, `retry_limit`, `nothing_to_submit`, `task_finished`.
