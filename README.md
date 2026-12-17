# Gatelane

> The gate between a coding agent and your main branch. Driven from Telegram or your terminal.

Gatelane is owned by Zelo LLC. You text a bot from your phone, or run one
command in a terminal, Cline does the work in a git repo on your machine, and
the branch, the tests and the screenshots come back with a verifiable proof
card. You approve what happens next. Nothing merges itself.

It is not tied to one codebase. Point it at any repo and it behaves the same way.

```
Telegram  ──►  bridge  ──►  cline CLI  ──►  your repo (git)
   ▲                            │
   └──── text, files, photos ───┘        model: OpenRouter or local
```

## See it

![The chat: start a task, see the result, ship it](docs/screenshots/telegram.svg)

![The end-to-end smoke run in a terminal](docs/screenshots/terminal.svg)

## Proof, not just a diff

Every task leaves a **Gatelane proof card**. It is saved under
`.gatelane/proofs/` in the queue repo, sent by `proof` in the chat, and, with
`PR_MODE=true`, replaces the pull request body on every rework and posts a
`gatelane/gate` commit status on GitHub.

```markdown
## Gatelane proof

**Task:** Add CSV export
**Branch:** `agent/add-csv-export`
**Commit:** `abc1234`
**Gate:** ✅ passed — `npm test`
**Changed files:** 2
**Evidence:** 1

### Files changed
- `src/export.js`
- `test/export.test.js`
```

A reviewer sees exactly what was asked, which gate command ran, what changed,
and which screenshots the agent produced. No chat history or laptop access
needed.

## Rather not run it yourself?

Gatelane is MIT and free to run. If you would rather someone else kept it
healthy, there is a **managed option**: Zelo LLC runs the bridge on your bot,
wires your repo and tracker, keeps it updated, watches the gates, and answers
when a task wedges at 11pm.

You keep your repository, your model account (no markup on tokens) and your git
history; there is no proprietary runtime and nothing locks if you stop.

Two shapes. The quantity on either link is the number of bridges (one bot, one repo):

- **[Managed](https://buy.stripe.com/dRm4gB63gebJaMrb436sw02)** - $200 per bridge per month. Setup is included.
- **[Setup only](https://buy.stripe.com/aFacN79fsaZx9In8VV6sw03)** - $600 once per bridge. You keep running it.

A second bridge on your own machine is [$50 per month](https://buy.stripe.com/6oU00lbnA0kTaMr7RR6sw04). The quantity is how many extra bridges. `make wizard` asks before it creates one. The first bot token registered for the machine stays free, and [gatelane.net](https://gatelane.net) is what records that and how many bridges the machine may run.

**[Book a 20-minute call](https://calendar.app.google/6YbMgQQ2rw7WRaS39)** if you want to talk it through first. Email [support@zelo.chat](mailto:support@zelo.chat). What managed includes is on [gatelane.net](https://gatelane.net).

## Start here: the wizard

You do not need to read anything else to get running. One command walks you
through every value, checks it as you type, writes your `.env`, verifies the
whole setup and offers to start the bridge:

```sh
git clone https://github.com/sahil311289/gatelane.git
cd gatelane
make wizard        # or: node scripts/wizard.mjs
```

The wizard asks for, in this order, and verifies each one:

1. **Node, git and `cline`** - checks the three tools are on your PATH.
2. **Telegram bot token** - calls `getMe`, so a typo is caught immediately and
   you see the bot's username before moving on.
3. **Your chat id** - you send your bot any message, the wizard reads it from
   `getUpdates` and fills the id in itself. Typing it by hand is also allowed.
4. **The repo to work in** - a **local path only** (`~/code/app`, `/srv/app`).
   Gatelane never clones the work repo, so there is no git auth for it to get
   wrong: clone it yourself and point Gatelane at the folder. It detects the repo's
   gate command (`go test ./...`, `flutter analyze && flutter test`, `npm test`,
   `cargo test`, `pytest`) so you can accept or change it. A GitHub slug is
   refused here with that instruction.
5. **Where the queue lives** - its own repo by default, so task edits never mix
   with code commits; or inside the work repo if you prefer one repo. The
   recommended spot is **next to your work repo** (`~/code/app` ->
   `~/code/app-queue`), and accepting it creates and `git init`s that folder for
   you. A path or a GitHub slug both work, and the four-section file is found
   there or created.
6. **Where tasks come from** - the queue file (default, no account), **GitHub
   issues** (labels, plus a Projects v2 column move when you give a board
   number), or **Jira** (a JQL search). Credentials are checked live before they
   are saved.
7. **The models** - two picks from a list, both defaulting to DeepSeek
   (`deepseek/deepseek-v4.1-flash-1214`): the model that **writes the code**, and
   the model that **sorts the queue**. Any other id can be typed. OpenRouter keys
   are checked against `/key`, local servers through `/v1/models`.
8. **The rules** - every workflow rule you might want to change: tasks open at
   once, whether the next task starts on its own, how often tasks may update
   automatically, whether a merge needs "ship it", whether the gate must pass,
   commit message style, branch prefix. A re-run shows what you picked last time.
9. **Behaviour** - task timeout, the time each day the queue is sorted, gate
   output in chat, evidence folder (always `.evidence/` in the queue repo), log
   level.
10. **A summary to confirm** - then it writes `.env` with `0600`, runs `doctor`,
   and asks whether to start the bridge now.

Re-run `make wizard` any time; it reads the existing `.env` and only asks what
you want to change.

## What you get

| Piece | What it does |
|---|---|
| `scripts/wizard.mjs` | The interactive setup. Every value, checked live, ending in a working `.env`. |
| `bridge/` | Zero-dependency Node bridge: long-polls Telegram, runs `cline` in a repo, sends the answer back. Text, photos, approvals. |
| `.clinerules` | The workflow the agent lives by: one task at a time, a branch per task, tests before review, never commit to `main`. |
| `docs/workflow.md` | The queue: `Approved for Execution`, `In Progress` (cap 1), `Done`, `Backlog`, and the commands `start N`, `approve 1,4`, `done 1`, `add A`, `add+approve A`. |
| `docs/the-stack.md` | The models we use, the fallback order, and when a local model is good enough. |
| `stack/` | `docker compose` for a local model (Ollama) and the env it needs. |
| `scripts/doctor.mjs` | Checks token, chat id, model key, `cline`, `git` and repo access, with a fix for each failure. |
| `scripts/smoke.mjs` | `make smoke`: the whole loop end to end with a fake Telegram, a throwaway repo and a fake agent. No network. |
| `docs/` | `quickstart`, `architecture`, `workflow`, `the-stack`, `integrations`, `local-llm`, `cost-model`, `telegram-setup`, `ops`, `security`, `troubleshooting`, `faq`. |
| `CHANGELOG.md`, `LICENSING.md`, `TRADEMARK.md`, `SECURITY.md` | what changed, what the licence covers, what the name covers, how to report a problem. |

## Why the queue lives in its own repo

The queue is the thing you edit most, and it is not code. Keeping it in a
separate repo means a task edit commits on its own branch in its own history, the
work repo only sees code, `git status` in your project stays quiet, and the
queue can be shared by several work repos if you want one backlog for all of
them. Set `QUEUE_REPO` (the wizard fills it in when you choose a separate repo);
leave it empty and the queue sits in `AGENT_REPO`.

Recommended layout: both side by side, so `cd ..` is the whole navigation.

```
code/
  app/               ← AGENT_REPO (the code)
  app-queue/         ← QUEUE_REPO (QUEUE.md, task edits)
```

The wizard then asks whether that repo stays on this machine or is pushed to
origin. `QUEUE_PUSH=false` keeps every queue commit in the folder.
`QUEUE_PUSH=true` pushes to `GIT_REMOTE` and pulls that branch when the bridge
starts, so another checkout of the queue sees the same list. Choosing push when
`origin` is missing creates a private GitHub repo.

## Why DeepSeek

Both models default to `deepseek/deepseek-v4.1-flash-1214`, the current Flash
release. That is not a guess at what might be good: its predecessor was #1 by tokens
processed on [OpenRouter's rankings](https://openrouter.ai/rankings) for weeks, and
this is the same model, newer. Rates are in `docs/the-stack.md`.

It is also, at OpenRouter's published rates on 2026-12-07, the cheapest thing holding
that spot: **$0.02 per million input tokens and $0.20 per million output tokens**.
A task that reads 600k tokens and writes 20k costs about **$0.016**; the same task on
Claude Sonnet 4.5 ($3.00/$15.00 per million) is about **$2.10**, and on GPT-5
($1.25/$10.00) about **$0.95** - 60 to 130 times more. That is why it is the default
for both coding and sorting. Rates and rankings both move: `openrouter.ai/models`
and `openrouter.ai/rankings` are the pages to check before you change it.

Nothing is pinned, though: the wizard lists a shortlist, accepts any model id, and
the two pages above are where to check before changing the default.

The coding and chat model runs at `REASONING_EFFORT=high` by default, set by the
bridge itself rather than by whatever Cline's `/model` last chose. Sorting and task
titles use the same model with reasoning off, because a line of JSON does not need
thinking tokens and a small `max_tokens` would otherwise be spent before any answer
appears. `usage` in the chat shows the model, effort, session turns, context token
size, session token totals and daily spend; `compact` rotates the session at once
with a short recap. Chat sessions also run Cline's deterministic `basic` compaction
and cap each model call's output tokens, so a single long turn cannot grow without
bound. CLI task and CLI chat runs get the same ceiling: Cline CLI has no
`--max-tokens` flag, so the bridge writes `maxTokens` into Cline's provider settings
file on start (`CLI_MAX_OUTPUT_TOKENS`). Voice notes sent to the bot are transcribed
locally with `whisper.cpp` using a model cached from the free
[`gatelane-models`](https://github.com/sahil311289/gatelane-models) repo, so a
spoken `status` or `start next` becomes a command with no external transcription
API call. When voice is chosen, `make wizard` checks for `whisper-cli` and
`ffmpeg` and offers to install missing packages with Homebrew
(`brew install whisper.cpp ffmpeg`); if they still cannot be installed it saves
voice off with the manual command instead of leaving it broken.

## The rules are yours to set

Everything about how the agent behaves is a value in `.env`, asked for by the
wizard, and shown again on a re-run with your last answer as the default. Type
`rules` in the chat to see the current set.

| Rule | Default | What it changes |
|---|---|---|
| `MAX_CONCURRENT_TASKS` | `1` | how many tasks may be open at once; above 1 they run in parallel on their own branches |
| `MAX_BRIDGES` | `1` | how many bridges this machine may start. The license service decides the cap. This number can only lower it. |
| `AUTO_START_NEXT` | `false` | start the next approved task when one finishes |
| `AUTO_UPDATE_MINUTES` | `0` | kept at 0: a task starts when you message the bot, not on a timer |
| `MERGE_REQUIRES_APPROVAL` | `true` | a finished branch waits for "ship it" |
| `AUTO_SHIP` | `false` | the opposite of the row above; both are shown so nothing is implicit |
| `REQUIRE_GATE` | `true` | a task is not done unless its gate passes |
| `CONVENTIONAL_COMMITS` | `true` | commit messages get a `feat:`/`fix:` prefix |
| `BRANCH_PREFIX` | `agent/` | every task branch |
| `SORT_TIME` | | unused: reply `sort now` when you want the queue reordered |
| `TASK_TIMEOUT_MINUTES` | `45` | how long one task may run before it is killed |
| `CHAT_TIMEOUT_MINUTES` | `10` | how long a chat message may work before it is killed and can be continued with `continue` |
| `REASONING_EFFORT` | `high` | reasoning effort for the coding/chat model (`none`/`low`/`medium`/`high`/`xhigh`); queue sorting and titles turn reasoning off |
| `SESSION_MAX_TURNS` | `25` | chat turns before the bridge starts a fresh Cline session with a handoff note; `0` never rotates |
| `SESSION_MAX_INPUT_TOKENS` | `100000` | largest single-request context allowed in a chat session; reaching it rotates with a short recap; after three mid-turn rotations the fresh session finishes the turn with Cline compaction; `0` disables |
| `CHAT_MAX_OUTPUT_TOKENS` | `16000` | cap per chat model call, covering reasoning tokens too; `0` = model default |
| `CLI_MAX_OUTPUT_TOKENS` | `16000` | cap per Cline CLI model call, applied to the provider settings file on bridge start; `0` = model default |
| `VOICE_TRANSCRIBE` | `true` | transcribe Telegram voice notes locally with `whisper.cpp`; `false` only saves the audio file |
| `VOICE_MODEL` / `VOICE_LANGUAGE` | `base.en` / `en` | local ggml Whisper model and spoken language; the model is cached from the free `gatelane-models` GitHub repo |
| `VOICE_MODEL_MANIFEST` | GitHub `model.json` | where the split model manifest is fetched once; override for a self-hosted or local model |
| `CHAT_COMPACTION_STRATEGY` | `basic` | Cline compaction inside chat sessions: `basic` (no extra model call), `agentic` (summariser; costs tokens), `off` |
| `CLINE_COMPACTION` | `basic` | compaction passed to the `cline` CLI (`--compaction`) for task and CLI chat runs |
| `CHAT_ENABLE_SPAWN` / `CHAT_ENABLE_TEAMS` | `false` | subagents/teams in chat sessions; off to avoid extra tool schema tokens on every call |
| `KEEP_GOING_NUDGES` | `1` | how many times a cloud turn that stopped early is nudged to continue; a local model is not capped |
| `RESUME_COOLDOWN_MINUTES` | `180` | the same unfinished work is not auto-resumed again for this long across restarts (`0` always resumes) |
| `PR_MODE` | `false` | push and open a pull request (`gh pr create`); "ship it" merges the PR, and the PR body carries the Gatelane proof card |
| `PR_STATUS_CHECK` | `true` | with `PR_MODE`, post the gate result as the `gatelane/gate` commit status on the PR commit |
| `MAX_TASKS_PER_DAY` | `0` | daily cap on tasks; `0` means no cap |
| `MAX_RUN_MINUTES_PER_DAY` | `0` | daily cap on agent minutes, which is what a run costs in wall time |

## The queue is sorted when you ask

Reply `sort now`. The sorting model reads the approved tasks, re-orders them by
value, risk and what blocks what, rewrites the list and stamps
`<!-- gatelane:sorted ... -->` into the queue. A model answer that is partial or
nonsense can only re-order: nothing is ever dropped. The bridge does not wake up
to sort, or to start a task, on its own. On a restart it asks the model to look
at the current unfinished task and resume it. A dropped chat, session, or hub
reconnects on its own.

## Integrations: Jira, GitHub, or the file

The queue file is the default and needs no account anywhere. Set `TASK_SOURCE`
to read and update tasks where your team already works:

| Source | What Gatelane reads | What it writes back |
|---|---|---|
| `file` (default) | the queue file's four sections | the queue file |
| `github` | issues carrying the approved label | swaps labels to in-progress then done, comments the branch and gates, and moves the Projects v2 card when a board number is set |
| `jira` | a JQL search of your choice | transitions the issue to in-progress, comments the branch and gates, transitions to done |

With a tracker as the source every command maps onto it: `start` claims and
completes the issue, `approve` adds the agreed label (or transitions the ticket),
`add` creates one, and `sort now` records today's order in `.gatelane/order.json`
so `start next` runs the right task first without rewriting your board. Setup,
permissions and the failure rules: `docs/integrations.md`.

## How a task runs

```
you: start 1
bot: picked "Add CSV export to the reports page" (branch agent/csv-export)
     plan: 4 steps ... running
bot: done. tests 42/42, branch agent/csv-export pushed.
     review? -> reply "ship it" to merge, or "rework <what>" to retry
```

For every task the bridge:

1. Reads the queue file (in `QUEUE_REPO`, or `AGENT_REPO` when that is empty)
   and takes the first approved item.
2. Checks out `agent/<slug>` from `main` (it never commits to `main`).
3. Runs `cline` in the selected repo, or in the folder that holds every selected repo, with `.clinerules` plus the task.
4. Runs `GATE_COMMAND` for that repo.
5. Commits and pushes only when the gates are green.
6. Posts what was done, whether the gate passed, the queue counts, and any screenshots it produced.

Then it stops and waits for you.

## Commands the bot understands

The bridge registers this list with Telegram, so the `/` menu in the chat shows it.

| Message | Effect |
|---|---|
| `start N` / `start next` | open approved item N (or the head) and run it |
| `approved short` | the one-line title of each approved task. A title is written when the task is added, and again on this command if an older task does not have one yet. The same list is sent when a task finishes |
| `approved long` | the full task text stored under that title |
| `backlog` / `inprogress` / `done` | that section, one line each. `done 1` still marks an approved task done |
| `approved_add TEXT` / `approved_add_top TEXT` | add that text to the bottom, or the top, of approved. The same pair exists for `backlog`, `done`, and `inprogress` |
| `approve 1,4` | move backlog items to the bottom of `Approved for Execution`, in that order |
| `done 1` | mark approved task 1 `Done` without running it (`mark 1 as done` works too) |
| `ship it` | merge the finished branch into `main`, mark the task `Done` |
| `rework <note>` | re-run the current task with your note |
| `status` | queue counts, running task, last gate result |
| `stop` | kill the running Cline process |
| `files` | list the files the last task changed |
| `diff` | send the last task's diff as a file |
| `sort now` | re-sort the approved queue |
| `bridges` | every bridge on this machine, how many `MAX_BRIDGES` allows, and which are answering |
| `enable 2` / `enable all` | start bridge 2, or every bridge that is set up here (`start all bridges` works too) |
| `rules` | print how the workflow is configured right now; `make wizard` changes it |
| `logs` | the tail of the newest run log; `logs file` sends the whole thing |
| `proof` | the latest Gatelane proof card: gate, files, evidence, model and duration; `proof file` sends the markdown file |

Anything else, on every bridge, goes to that bot's own Cline session, in act
mode, the same idea as `cline connect telegram`. Each bot keeps its own
session. Every bot is told to do exactly what you wrote, and it is given that
bot's queue file so a sentence can change the list. A message while it is
working steers that same session. The reply is edited in place as it grows.
`start` and `rework` remain the direct task runs: a branch, the rules, and the
gate.

## From a terminal or CI (no Telegram)

The same engine has a headless entry point. It reads the same `.env`, uses the
same queue, rules and gate, and needs no bot token or polling process:

```sh
make cli ARGS='status'
make cli ARGS='run next'
make cli ARGS='run "fix the empty login email"'
make cli ARGS='proof'
make cli ARGS='ship'
```

Or call it directly:

```sh
node bridge/src/cli.mjs run next --repo ~/code/app
node bridge/src/cli.mjs run "add a health endpoint" --repo . --gate 'npm test'
node bridge/src/cli.mjs proof
```

`run "task text"` puts that task at the top of the queue file, runs the same
branch → agent → gate → commit → PR pipeline, and exits non-zero when the gate
or agent fails. Flags (`--repo`, `--queue`, `--file`, `--gate`, `--base`,
`--model`, `--no-pr`, `--no-sync`) make it usable from a CI runner without a
wizard-written `.env`. Full examples and a GitHub Actions recipe are in
[docs/cli.md](docs/cli.md).

## Test it before you trust it

```sh
make lint     # parse every file, exactly what CI runs first
make test     # the bridge tests, no network
make smoke    # the whole loop end to end: fake Telegram, throwaway repo, fake agent
make doctor   # your .env, your token, your repos, your model
```

The smoke run is the one to watch: it starts with an empty queue, runs a task,
runs the gate, commits, pushes, ships, merges, and checks the queue says Done.

## Run it forever

Saying yes at the end of `make wizard` installs the bridge as a user service. On macOS that is a LaunchAgent, so a reboot starts it again at login. A crash comes back. A dropped chat, hub socket, or Cline session reconnects on its own, and an unfinished task is handed back to the model. A clean exit stays down, including when a cancelled seat stops the bridge.

```sh
# which bridges are loaded, and which have a pid
launchctl list | grep gatelane

# restart it (picks up code changes)
launchctl kickstart -k gui/$UID/dev.gatelane.bridge

# stop it and leave it stopped
launchctl bootout gui/$UID/dev.gatelane.bridge
```

- systemd: `docs/ops.md#systemd`
- launchd on macOS: `docs/ops.md#launchd`
- cron with a lockfile: `docs/ops.md#cron`

One process, no database. State lives in the queue file and in `~/.cline`.

## Local model instead of OpenRouter

```sh
cd stack && docker compose up -d       # ollama + qwen2.5-coder:7b
make wizard                            # choose "local" when it asks
```

What a local model can and cannot do on this stack, and the hardware it needs:
`docs/local-llm.md`. What each OpenRouter model costs per task:
`docs/cost-model.md`.

## What this is not

- Not a hosted service. It runs on your machine, from your repo.
- Not a sandbox. Cline runs with your permissions; read `docs/security.md`
  before you point it at something you care about.
- Not affiliated with Cline, Telegram, OpenRouter, Ollama, or Anthropic.

## Licence

Gatelane is owned by Zelo LLC. The software is MIT licensed. Copy it, rename it, sell your own version, no attribution needed.
