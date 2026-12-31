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
| User | Creates tasks, writes plans, stops unwanted runs, reviews submissions, leaves inline diff comments to request changes, accepts or rejects results, runs tests and commits with their own tools | Hand over file writes or commands |
| Agent | Reads the user's files, builds an edit list, calls `submit` to persist it and exits; revises pre-loaded edits in a fresh stateless turn when asked | Write files, run tests or commands, decide when edits apply |
| Warden | Starts each proposal or revision turn, validates and persists each edit list and submission on disk, shows native diffs across front ends, applies an accepted submission directly from disk | Merge, resolve conflicts, run commands, use Git |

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
3. **Submit.** An agent calls `submit`, which statelessly persists the submission summary and
   `review` phase on disk and completes the agent's turn immediately, closing its agent process.
   In the CLI, `warden "<prompt>"` spawns the run in the background and exits immediately by
   default (`--wait` waits for submission). The task card shows **Ready for Review** across VS Code,
   Neovim and `warden list` / `warden diff`, surviving window reloads and process exits.
4. **Review.** The user opens diffs of the current file against a candidate's proposed content in
   VS Code, Neovim or `warden diff`.
5. **Decide.** A decision covers one candidate's whole submission, from any front end.
   - **Comment** (an inline diff comment in VS Code or Neovim, or `warden comment <id> "<text>"`):
     keeps that candidate's saved edit list and starts a stateless revision turn carrying the
     original prompt, previous summary, pre-loaded edit list and feedback. Comments added while that
     candidate is already revising queue on disk and start a revision turn automatically when that
     turn submits.
   - **Reject** (`warden reject`): discards that result with zero model calls. On a single-run task
     (or when no other Multi-Run candidate remains active or ready), the task and its persisted
     artifacts are removed immediately; on a Multi-Run task with remaining candidates, only that
     candidate is discarded.
   - **Accept** (`warden accept`): Warden matches every saved edit again in the current files with
     zero model calls. If all match, it writes them atomically, stops any sibling candidate runs,
     cleans up the task's run and edit files, and marks the task `applied`. If any does not match,
     it writes nothing and starts a stateless revision turn naming each edit that cannot be applied
     while sibling candidates continue undisturbed.
   - **Automatic conflict re-proposal on disk changes**: while a submission is waiting on the
     checked-out branch in VS Code or Neovim, if a target file on disk is saved or updated (for
     example by the user's editor or by accepting another task) and an edit no longer matches,
     Warden automatically launches a stateless revision turn with the unmatched-edit notices without
     waiting for **Accept**. Non-conflicting changes to other lines of the same file keep the
     submission waiting and refresh open review diffs in place; unsaved editor buffers and branch
     checkouts never trigger re-proposal.

Tasks are independent, and their order is the user's own arrangement: it schedules nothing. Two
tasks may propose changes to the same file. Whichever is accepted second is matched against the file
as the first left it, and is not applied if its text is gone. Matching compares text, not meaning:
an edit whose text is still there is applied even when an earlier acceptance changed what it means,
so the user's review is the only check on that.

## Plans

Work that takes several tasks can be written down as a plan: an ordinary [D2](https://d2lang.com)
file in the user's folder. The user writes all of it. Neither Warden nor an agent changes the file;
an agent carrying out a step is refused an edit to it.

```d2
token: Extract the token check {class: done}
refresh: Refresh automatically {
  tooltip: Renew the token five minutes before it expires. Fall back to the login page.
}
migrate: Migrate the old endpoints
test: Cover both paths

token -> refresh -> test
token -> migrate -> test
```

- **A shape with a box is a step.** Its label is the sentence in the box, and its `tooltip` holds
  what is too long for the box and is given to the agent.
- **Words without a box are a note.** A Markdown block, or a shape with `shape: text`, explains the
  plan and cannot be started. See [Notes](#notes).
- **An arrow is an order.** It tells the reader and the agent what comes first. It holds nothing
  back: the user may start any step that is not done.
- **The class `done` marks a finished step.** The user writes it when they consider the step
  finished, as `class: done` in the shape, `token.class: done` on a line of its own, or in a list
  with other classes, `class: [ui; done]`. On a container it marks every step inside.
- **A container groups steps.** An arrow to or from a container counts for every step in it, and its
  label and `tooltip` are given to the agent with each of its steps.

Warden does one thing with a plan: it starts a task for the step the user picks. The task is titled
with the step's label and is an ordinary task in every other way: it is listed, reviewed and decided
on like any other, and may also be started twice. Its prompt carries the step and its `tooltip`, the
groups around it, the notes that concern it, the steps that are done, and the other open steps with
their place in the order, so that the agent leaves their work out. Warden keeps no link from the
task back to the step, so the user can rename, reword and reorder steps at any time, and accepting a
submission marks nothing.

A done step is green in the picture and carries a `+` in lists. Any other look is the user's. Warden
puts its green before the plan's text when it draws the picture, never in the file, so a
`classes.done` in the plan overrides it.

Warden reads shapes, labels, tooltips, arrows and the class `done`. Steps that come from an import,
a glob or another board are not read, nor is a `done` set by a glob; the plan says so, as it does
when arrows form a circle.

The step list needs nothing installed. The picture is drawn by the user's own `d2`, and in Neovim
converted by `rsvg-convert` or ImageMagick; without them everything but the picture works. See
[VS Code](vscode.md#plans), [Neovim](nvim.md#plans-leaderwp--wardenplan) and the
[CLI](../packages/cli/README.md#plans).

### Notes

```d2
scope: |md
  Change the login only. Leave the sign-up as it is.
|
expiry: |md
  Read the expiry from the configuration.
|
expiry -> refresh
```

D2 draws text, Markdown, code, formulas and images without the box of a step, and Warden treats them
as notes, unless they are given another shape such as `shape: rectangle`. The agent receives the
words of a note, not the note as work:

- a note with no arrow goes with every step;
- a note with an arrow to or from a step goes with that step only, and at a container with every
  step inside;
- a note inside a container, with no arrow, goes with the steps of that container.

Notes never change the order of the steps: in `a -> note -> b`, `b` still comes after `a`. An image
without a label is not passed on. Comments that start with `#` are neither drawn nor put in the
prompt, though an agent can open the plan like any other file in the folder.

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
