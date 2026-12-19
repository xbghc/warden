# Workflow

Warden keeps the user in control of what an agent changes. The user describes a change, an agent
proposes edits, and the user's files change only when the user accepts them. The agent reads and
proposes, and does nothing else.

Two things follow from an agent that never writes. The user decides on every change before it
exists in a file, instead of undoing it afterwards. And tasks do not disturb each other or the
user's own work, so several can be in progress in one folder at once, with no worktree or copy.
Warden is not an autonomous coding agent: it runs nothing and finishes nothing on its own.

## Responsibilities

| Party | Does | Does not |
| --- | --- | --- |
| User | Writes tasks, talks to the agent, reviews submissions, accepts or rejects, runs tests and commits with their own tools | Hand over file writes or commands |
| Agent | Reads the user's files, builds an edit list, submits it, answers rejection comments | Write files, run tests or commands, decide when edits apply |
| Warden | Keeps tasks and conversations, validates and stores each edit list, shows native diffs, applies an accepted submission | Merge, resolve conflicts, run anything, use Git |

## The loop

1. **Create a task.** A task is a title on the branch that is checked out. It gets no directory,
   clone or branch of its own. Its agent reads, and accepting writes, the checked-out files, so the
   task continues only on that branch; see [Branches](vscode.md#branches).
2. **Chat.** The agent reads the user's folder as it is, including saved edits the user makes
   meanwhile. It adds edits to the task's edit list; each edit is written against the user's file,
   never against another edit. See [Edit lists](edits.md).
3. **Submit.** The agent calls `submit`, which does not return until the user decides. The task shows
   **Review** and expands into the files it would change.
4. **Review.** The user opens native diffs of the current file against the proposed content.
5. **Decide.** A decision covers the whole submission.
   - **Reject** with a comment: the comment goes back to the agent, the edit list is kept, and the
     loop returns to step 2.
   - **Accept**: Warden matches every edit again in the current files. If all match, it writes them,
     the task is finished and its agent session is closed. If any does not, it writes nothing and
     tells the agent which edit cannot be applied; the loop returns to step 2.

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
- A finished task takes no further messages. Follow-up work is a new task.
- Several tasks progress at once only on the checked-out branch. A task of another branch waits
  until that branch is checked out or the task is moved to the current one.
- Warden runs no test, build or Git command. Accepted edits are ordinary changes in the working
  tree, which the user checks and commits.
- The agent cannot verify its own proposal by running it. Whatever the user finds goes back as a
  rejection comment.
- On the ACP channel Warden declines what an agent asks permission for, but cannot stop an agent
  configured to write without asking. See [Working with agents](agent.md).
