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

## Where a new task goes

`/approved_add` and the other `_add` commands put the text at the bottom of
that section. The `_add_top` commands put it at the top. A sentence is not one
of those commands: every bot's session does exactly what you wrote, in that
bot's queue file. Approving a backlog item still appends it to approved, so
the oldest approved task stays at the head and is what `start next` runs.
`sort now` re-orders approved on purpose.

## The commands

| You say | What happens |
|---|---|
| `start next` / `start 2` | the head (or that number) of the approved list is branched, run, gated, committed |
| `backlog` / `inprogress` / `done` | that section, one line each. `done 1` still marks an approved task done |
| `approved_add` / `approved_add_top` | the text after the command is added to the bottom, or the top, of approved. `backlog`, `done`, and `inprogress` have the same pair |
| `approve 1,4` | backlog items 1 and 4 move to the bottom of approved, in that order |
| `done 1` | approved item 1 moves to Done without a run; `mark 1 as done` says the same |
| `ship it` | merges the finished branch into the base branch, writes the Done record |
| `rework <note>` | runs the current task again with your note in the prompt |
| `/specify WHAT` | drafts a spec in `.gatelane/specs/` before any code is written |
| `/clarify [ANSWER]` | asks about, or folds your answers into, the current spec |
| `/plan [NOTE]` | writes the approach for the current spec |
| `/tasks [NOTE]` | breaks the plan into an ordered checklist |
| `/implement` | queues the ready spec as a task and starts it |
| `status` | counts, what is running, the last gate, when it last sorted |
| `rules` | the live configuration |
| `sort now` | re-sort the approved list today |
| `stop` | kill the running agent |
| `bridges` | every bridge on this machine, how many the license service allows, and which are answering |
| `best model` | check OpenRouter's rankings now and switch every bridge to the #1 model by weekly tokens |
| `enable 2` / `enable all` | start bridge 2, or every bridge that is set up here, in one reply |
| `files`, `diff` | what changed on the branch |
| anything else | one Cline session for this chat. The model does exactly what you wrote. A message while it works steers that session |

## Spec before code

A vague prompt costs hours. The spec commands make the thinking happen in chat
first, one stage at a time, and each stage refuses to skip the one before it:

1. `/specify add CSV export to the list page` writes
   `.gatelane/specs/add-csv-export.md` in the work repo with a title, the
   problem, requirements, and the open questions the model still has.
2. `/clarify cap it at 10000 rows` folds your answer in and drops the question.
   `/clarify` on its own just asks again.
3. `/plan` refuses while a question is open. Once none are, it writes the
   approach: numbered steps naming the files and how it will be checked.
4. `/tasks` turns the plan into an ordered checklist.
5. `/implement` queues the spec as an approved task and starts it.

The gate is on the task, not only on the command: a task whose text names a spec
(`.gatelane/specs/<slug>.md`) will not start until that spec has requirements,
no open questions, a plan and a task list. The newest spec is the one written
last, so `/clarify`, `/plan` and `/tasks` always act on what you just worked on.

## Pull requests, when you have a team

Set `PR_MODE=true` and the run stops at a pull request instead of a push you could
merge yourself: the branch is pushed, `gh pr create` opens it (or reuses the one
already open for that branch), and `ship it` becomes `gh pr merge --delete-branch`.
The Done record says "pull request for `agent/...` merged" so the queue shows which
path was taken. `make doctor` checks `gh` is installed when this is on.

The pull request body is the **Gatelane proof card**: task, branch, commit, gate
command and result, changed files, evidence, model and duration. A rework updates
the body with the latest proof. Unless `PR_STATUS_CHECK=false`, the bridge also
posts a `gatelane/gate` commit status on the PR commit, with the gate command in
the description and the PR as the target link. The same proof is saved under the
queue repo's `.gatelane/proofs/` and can be fetched with `proof` or
`proof file` in the chat.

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

## Talking to it

A sentence goes to that bot's Cline session, in act mode. This is the same for
every bridge. The next sentence in the same chat continues it. Each bot keeps
its own session. When that session has ended, the next message opens a new one
and that message is the task. If the hub socket or the chat poll drops, the
bridge reconnects and carries the same message out. The queue lists other work;
it does not replace what was just written. Every bot is told to do exactly what
you wrote, including a change to that bot's queue file, and to run the commands
that produce it. A message that arrives while it is working is steered into that
same turn, and the reply is edited in place as it grows.

`start` and `rework` still run a task directly, with a branch and the gate.
Say `stop` to end the run. `approve` and `done` still move items by number.

## When work starts

A task starts when you send `start` (or any other message the bot understands).
The bridge is waiting on that chat the whole time, and the reply comes back in
Telegram. It does not check in on a timer to start the next task.

A restart is the exception. If a task is in progress, or a turn was still
running when the process stopped, the bridge asks the model to look at that
work and resume it. The reply comes back in the chat. A task that is already
finished and only waiting on you stays waiting. Sleep, a dropped hub, or a
laptop restart uses the same path: reconnect, then continue.

The agent estimates the picked task before editing. A task that fits in the run
is done whole. A task that does not is split into chunks named A., B., C. in
its brief, and those chunks are done in order, one at a time. A chunk that does
not fit is left named in the brief for the next run.

## Sorting

Reply `sort now`. The sorting model re-orders the approved list and the queue is
stamped `<!-- gatelane:sorted … -->`. Missing or nonsense answers from the model
cannot lose a task: unknown indexes are ignored and unreferenced tasks keep their
place at the end.

## A harness beside the rules

`.clinerules` (and `AGENTS.md` with Hermes) is per repo. For instructions that
apply to every task in this queue, put a
[harness2](https://github.com/google-research/harness2)-style harness directory in
the queue repo at `.gatelane/harness/`. `make wizard` creates it with comment-only
starter files (so an untouched harness adds nothing to the prompt); existing
files are never overwritten on a re-run. The bridge auto-detects it; there is no
setting to turn on.

```
.gatelane/harness/
  systemprompt.md
  guardrails.md
  LongTermMEMORY.md
  tool_descriptions/tool_guidance.md
  skills/<name>/SKILL.md          # frontmatter: name:, description:
  sub_agents/<name>/AGENT.md      # frontmatter: mode: subagent, description:
  scripts/<name>.py
```

The four always-on files are inlined in the prompt, after the repo's own rules,
under `# Harness (.gatelane/harness)`. Skills, subagents and scripts are listed
with their absolute paths and descriptions so the agent reads or runs them only
when the task matches; they are not pasted into every prompt. Files that contain
only harness2 baseline HTML comments (`<!-- c1 ... -->`) are treated as empty.
`plugin/` is OpenCode-only and is ignored.

With `TOKEN_SAVINGS=on`, a longer rules block is sent as the lead of each rule
and the pointer at the end names `.clinerules and .gatelane/harness`, so the full
text stays one file read away.

### A code graph for faster search

If a work repo has a local [CodeGraph](https://github.com/colbymchenry/codegraph)
index in `.codegraph/`, the task prompt gains a `# Code graph` section pointing
the agent at the `codegraph_explore` MCP tool for architecture, where-is,
who-calls and impact questions before it falls back to `grep`, and telling it to
exclude `.codegraph` from text searches. Repos without an index get no extra
text, and the Hermes chat system prompt carries the same note.

`make wizard` asks at the end whether to build the index (off by default). If
chosen it checks for `codegraph` on `PATH`, offers `npm i -g
@colbymchenry/codegraph` when missing, runs `codegraph init -y --local-only` for each work repo (or `codegraph sync` when an index already exists), and wires
the `codegraph` MCP server into the chosen agent: merged into
`~/.cline/data/settings/cline_mcp_settings.json` with `codegraph_explore`
auto-approved for Cline, or added with `hermes mcp add` for Hermes. Nothing
leaves the machine and no cloud project is needed. The MCP server also watches
files during a session; after merges made outside a session, run `codegraph
sync` in the repo.

### Improving the harness automatically

`make tune` runs [harness2](https://github.com/google-research/harness2)'s
Propose-Probe-Compose loop over a task from the queue (the first `Done` entry by
default, or `--task "..."`, `--section`, `--max-tasks`). Each rollout runs in an
isolated clone of the work repo with the candidate harness installed; the task
prompt is the normal Gatelane prompt and the repo's gate command decides whether
the run delivered. A refined harness is written to `.gatelane/harness/` only
when its final rollout's gate passed and the tree actually changed; the previous
harness is backed up under `.gatelane/tune/backups/` and the runs, evidence and
per-domain library stay in `.gatelane/tune/`. `--no-apply` only reports what
would be adopted, and `--scripted` is an offline smoke with a deterministic
proposer.

At `--k 1` one task costs four agent rollouts and three proposer sessions, so
the bridge only starts it automatically after a failed gate or a rework, at most
once per `AUTO_TUNE_HOURS` (default 168, weekly); `AUTO_TUNE=off` disables it.
See `tools/harness2/README.md` for every option.

### Automatic reflection after every task

After every finished task (passed or failed) the bridge makes one small model
call with the task brief, gate result, agent summary, changed files and current
harness. The model may reply `keep`, or name one bounded rule (8-240 characters)
for `guardrails.md`, `LongTermMEMORY.md` or
`tool_descriptions/tool_guidance.md`; the bridge appends it and adds
`Harness updated: added a rule to <file>.` to the task reply. Rules that weaken
the gate or tests are rejected, duplicates are skipped, and the always-on total
stays under 24,000 characters. Every decision is logged in
`.gatelane/tune/reflections.jsonl`. `AUTO_REFLECT=off` turns this off; it uses
the existing small/sort model call, not a second agent session.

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
