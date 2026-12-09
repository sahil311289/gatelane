# The workflow: a queue, approvals, and a cap of one

The queue file has four sections. Every command moves a task between them; the
agent never decides on its own what happens next.

```markdown
### Approved for Execution
1. **Add CSV export.** …what "done" means…
2. **Fix the login form.** …

### In Progress

1. **Add CSV export.** … Started 2026-12-07 on `agent/add-csv-export`. 

### Done

- **Event titles include the date.** … Done 2026-12-07: merged `agent/event-titles`.

### Backlog

1. Later: a search box on the events page.
```

## Why these four

- **Backlog** is where ideas go. Nothing in it runs.
- **Approved for Execution** is the only list `start` reads. Approving is the
  consent step: a task does not touch your repo until you put it here.
- **In Progress** holds at most `MAX_CONCURRENT_TASKS` tasks (default 1).
- **Done** is the record: merge branch, gate result, date.

## The commands

| You say | What happens |
|---|---|
| `start next` / `start 2` | the head (or number) of the approved list is branched, run, gated, committed |
| `approve 1,4` | backlog items 1 and 4 move to the front of approved, in that order |
| `add <text>` | appends to the backlog |
| `add+approve <text>` | appends and approves in one go |
| `ship it` | merges the finished branch into the base branch, writes the Done record |
| `rework <note>` | runs the current task again with your note in the prompt |
| `status` | counts, what is running, the last gate, when it last sorted |
| `rules` | the live configuration |
| `sort now` | re-sort the approved list today |
| `stop` | kill the running agent |
| `files`, `diff` | what changed on the branch |
| anything else | a one-off instruction to the agent, no queue changes |

## Pull requests, when you have a team

Set `PR_MODE=true` and the run stops at a pull request instead of a push you could
merge yourself: the branch is pushed, `gh pr create` opens it (or reuses the one
already open for that branch), and `ship it` becomes `gh pr merge --delete-branch`.
The Done record says "pull request for `agent/...` merged" so the queue shows which
path was taken. `make doctor` checks `gh` is installed when this is on.

## Daily caps

`MAX_TASKS_PER_DAY` and `MAX_RUN_MINUTES_PER_DAY` count today's runs in
`.gatelane/usage.json` in the queue repo, so a restart does not reset them. `start`
refuses once either cap is reached, and `status` prints today's usage next to the
cap. Zero means no cap, which is the default.

## The review gate

Nothing merges itself. A finished task ends its message with "Reply ship it to
merge, or rework <note> to try again". `MERGE_REQUIRES_APPROVAL=true` is the
default; `AUTO_SHIP=true` (its inverse) is there if you want green gates to merge
themselves, and the wizard asks the question explicitly so the choice is never
implicit.

## One at a time, or more

`MAX_CONCURRENT_TASKS` decides how many tasks may be open. The default is 1,
because two agents in one working tree overwrite each other's edits. If you raise
it, each task gets its own branch and the bridge runs them in parallel, telling you
`Ran in parallel (n still open)`.

## When work starts

A task starts when you send `start` (or any other message the bot understands).
The bridge is waiting on that chat the whole time, and the reply comes back in
Telegram. It does not check in on a timer to start the next task.

The agent estimates the picked task before editing. A task that fits in the run
is done whole. A task that does not is split into chunks named A., B., C. in
its brief, and those chunks are done in order, one at a time. A chunk that does
not fit is left named in the brief for the next run.

## Sorting

Reply `sort now`. The sorting model re-orders the approved list and the queue is
stamped `<!-- gatelane:sorted … -->`. Missing or nonsense answers from the model
cannot lose a task: unknown indexes are ignored and unreferenced tasks keep their
place at the end.

## What a task entry should contain

The agent reads the entry as the brief. A good entry says what to change, where,
and how you will know it worked:

```markdown
2. **Cap the export at 10k rows.** `reports/export.go` streams every row today.
   Stop at 10,000 and add a header row saying the file was truncated. Gate:
   `go test ./reports/...` must pass, with a test for the cap.
```

Brand names, market data and other untranslatable strings are the only things a
brief should never need to explain; everything else is on you to say once.
