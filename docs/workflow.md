# Workflow

Warden keeps the user in control of what an agent changes. The user describes a change or clicks a
`TODO` comment, an agent immediately proposes edits, and the user's files change only when the user
accepts them. The agent reads and proposes, and does nothing else.

Two things follow from an agent that never writes. The user decides on every change before it
exists in a file, instead of undoing it afterwards. And tasks do not disturb each other or the
user's own work, so several can run in one folder at once, with no worktree or copy. Warden is not
an autonomous coding agent: it runs no command and writes nothing on its own.

## Responsibilities

| Party | Does | Does not |
| --- | --- | --- |
| User | Creates tasks, stops unwanted runs, reviews submissions, leaves inline diff comments to request changes, accepts or rejects results, runs tests and commits with their own tools | Hand over file writes or commands |
| Agent | Reads the user's files, builds an edit list, submits it, answers inline diff comments in the same turn | Write files, run tests or commands, decide when edits apply |
| Warden | Starts each task's agent run, validates and stores each edit list, shows native diffs, applies an accepted submission | Merge, resolve conflicts, run commands, use Git |

## The loop

1. **Create and start a task.** Creating a task from the sidebar composer or **New Task** (clicking
   **Implement with Warden** on a `TODO` or `FIXME` comment pre-fills the sidebar composer first)
   records the checked-out branch and starts the agent immediately — or, when **Multi-Run (`N×`)**
   is toggled on (`--multi` in the CLI), starts all candidate slots configured in
   `warden.multiRunAgents` in parallel inside that single task. There is no chat panel. The task
   gets no directory, clone or branch of its own. Every candidate reads, and accepting writes, the
   checked-out files; see [Branches](vscode.md#branches).
2. **Propose.** Each running agent reads the user's folder as it is, including saved edits the user
   makes meanwhile. It adds edits to its own isolated edit list; each edit is written against the
   user's file, never against another edit. While an agent runs, **Stop** on the card stops it. See
   [Edit lists](edits.md).
3. **Submit.** An agent calls `submit`, which does not return until the user decides. The task card
   shows **Ready for Review** (with candidate tabs when Multi-Run is enabled) alongside the summary
   and the files it would change.
4. **Review.** The user opens native diffs of the current file against a candidate's proposed
   content.
5. **Decide.** A decision covers one candidate's whole submission.
   - **Comment in the diff**: an inline comment in the diff editor goes back to that candidate's
     agent as the `submit` result in the running turn, its edit list is kept, and the loop returns
     to step 2 for that candidate. Comments added in the diff while that agent is already revising
     queue on that candidate and are sent automatically when it submits again.
   - **Reject** on the card: discards that result without applying edits or asking the agent to
     revise. On a single-run task (or when no other Multi-Run candidate remains active or ready),
     the task and its edit list are removed immediately; on a Multi-Run task with remaining
     candidates, only that candidate is discarded.
   - **Accept**: Warden matches every edit again in the current files. If all match, it writes them,
     the task is finished, and all candidate sessions of the task are closed automatically. If any
     does not, it writes nothing and tells that running candidate which edit cannot be applied; the
     loop returns to step 2 while any sibling candidates continue undisturbed.
   - **Automatic conflict re-proposal on disk changes**: while a submission is waiting on the
     checked-out branch, if a target file on disk is saved or updated (for example by the user's
     editor or by accepting another task) and an edit no longer matches, Warden automatically
     returns the unmatched edit notices to that candidate session so it re-reads the updated file
     and re-submits without waiting for **Accept**. Non-conflicting changes to other lines of the
     same file keep the submission waiting and refresh open review diffs in place; unsaved editor
     buffers and branch checkouts never trigger re-proposal.

## Branch plans

When you want an agent to think through what to do next before changing code, flip the Workbench to
its **Plan** face (`warden plan` in the CLI). Each branch keeps at most one Markdown planning
document outside the project folder (`warden:plan.md` in the edit tools, read via `read_plan`), so
planning never creates untracked files in `git status`.

Planning uses the same task loop rather than a chat panel:

- A task started from the **Plan** composer (`warden plan "<goal>"`) inspects the repository and
  current branch plan, proposes creating or updating `warden:plan.md`, and waits in **Ready for
  Review**. You review the Markdown diff, leave inline diff comments to refine steps, and click
  **Accept** to save the branch plan.
- Clicking **Start** on an unchecked checklist item (`warden plan --step <n>`) launches a normal
  task for that step; the agent reads `read_plan` for context and proposes checking off `- [x]` in
  `warden:plan.md` together with the code edits in one atomic submission. You can also open the
  plan directly in the editor (**Warden: Open Plan in Editor**) and edit or check off items by hand.

Tasks are independent, and their order is the user's own arrangement: it schedules nothing. Two
tasks may propose changes to the same file. Whichever is accepted second is matched against the file
as the first left it, and is not applied if its text is gone. Matching compares text, not meaning:
an edit whose text is still there is applied even when an earlier acceptance changed what it means,
so the user's review is the only check on that.

## Boundaries

- An edit replaces exact text, or adds a whole new file. An edit list cannot delete or rename a
  file.
- There is no three-way merge and there are no conflict markers. Either every edit matches exactly
  once, or nothing of the submission is applied.
- A decision covers a whole submission. Edits are stored one by one, so deciding on single edits
  later would need no change to what is stored.
- There is no chat panel and no follow-up turn. If a run is stopped, fails or finishes without
  calling `submit`, its agent process is closed and the task cannot run again: delete it and create
  a new task with a clearer prompt.
- A finished task takes no further work. Follow-up work is a new task.
- A submission is offered for a decision only on the branch the task belongs to. A task of another
  branch waits until that branch is checked out or the task is moved to the current one.
- Warden runs no test, build or Git command. Accepted edits are ordinary changes in the working
  tree, which the user checks and commits.
- The agent cannot verify its own proposal by running it. Whatever the user wants changed goes back
  as an inline diff comment.
- On the ACP channel Warden declines write and command permission requests and approves configured
  tools automatically without interactive prompts, but cannot stop an agent configured to write
  without asking. See [Working with agents](agent.md).
