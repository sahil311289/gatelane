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

## Tools that make it cheaper, faster and safer

Gatelane ships with the pieces that are usually glued on separately, and each
one is optional or off until it applies to the repo:

| Tool | What it does |
|---|---|
| **Local code graph (CodeGraph)** | `make wizard` can index each work repo into `.codegraph/` (SQLite, MIT, no cloud account) and wire the `codegraph_explore` MCP server into Cline. A repo with an index gets a `# Code graph` section in its task prompt telling the agent to ask the graph for symbols, call paths and blast radius before grepping. On a ~350k-line repo the same symbol question ran in 7 iterations / 52.8k input tokens without it and 4 / 25.7k with the tool named (5 / 35.6k with only the prompt note). Repos without an index get no extra prompt text. |
| **Token savings (`TOKEN_SAVINGS`)** | A long rules file is sent as a digest of its rule leads; finished work moves to a working-state ledger beside the queue instead of staying in the conversation; rotation handoffs are compacted; and the agent gets `bridge/src/toolrun.mjs`, a sandboxed script that batches many reads/greps into one short result (`store`/`load` included). Session turns, input tokens and output tokens are capped. Over this repo `bridge/src/efficiency-bench.mjs` measured 531k to 57k estimated tokens across 30 task prompts, a 20-turn handoff and an 8-file survey. |
| **A harness that improves itself** | A harness2-style `.gatelane/harness/` in the queue repo contributes an always-on system prompt, guardrails, memory and tool guidance plus skills, subagents and scripts loaded by path. After every task one small model call may add at most one bounded rule (`AUTO_REFLECT`, logged in `.gatelane/tune/reflections.jsonl`). After a failed gate or a rework, `AUTO_TUNE` starts harness2's Propose-Probe-Compose loop in sandbox clones; a refined harness is adopted only when its gate passes, backed up first and throttled weekly (`make tune` runs it on demand). |
| **Spec-first workflow** | `/specify`, `/clarify`, `/plan`, `/tasks` and `/implement` write a spec into `.gatelane/specs/` before code: requirements, open questions, approach, checklist. A task that names a spec cannot start until its spec is ready, and each stage refuses to skip the one before it. |
| **Proof cards and PR mode** | Every run writes `.gatelane/proofs/<branch>.md` (task, commit, gate, files, evidence, model, duration). `PR_MODE=true` makes it the pull request body and posts `gatelane/gate` as a commit status; `proof` returns it in chat. Screenshots, videos and recordings saved under `.evidence/` are posted to the chat. |
| **Guards and spend limits** | Commits only ever land on the task branch, the gate must pass by default, and a secret scan (`.env`, keys, private keys, service accounts) blocks the commit before it can push. Daily soft/hard USD limits, daily task and minute caps, per-task timeouts, and a usage/cost footer on every reply keep spend visible; a failed provider cools down and the next model in `MODEL_ORDER` answers. |
| **Computer Use (CUADriver)** | With Hermes chosen, `make wizard` can give the agent control of this computer's screen, mouse and keyboard through CUADriver (Hermes' `computer_use` toolset, the pinned `cua-driver` binary installed into `~/.hermes/tools`). It installs the driver when missing, reports the macOS Accessibility and Screen Recording grants, writes `COMPUTER_USE=true`, and enables the toolset in the bridge's Hermes profile and the default profile. `make doctor` checks the driver and the grants. Cline setups skip it; it is local and free. |
| **Local where it can be** | Cline or Hermes as the agent; OpenRouter or a local model (Ollama, Magnitude, any OpenAI-compatible server) with fallback; local voice notes and spoken replies (`whisper.cpp`, `say`/`espeak-ng`); the code graph on SQLite; the queue in git. Only the bot and the model you pick need the network. |
| **Everyday operators** | `make wizard` checks every value live; `make doctor` diagnoses a setup; `make smoke` runs the whole loop offline with fakes; `make prune` clears old sessions; `make restart` restarts every bridge without unloading it; `make watchdog` checks every bridge for stuck sessions, dead processes and queued replies; `make cli` runs tasks, status, proof and ship with no Telegram; multi-repo workspaces, GitHub/Jira/file task sources, and Telegram buttons, live progress, message steering and durable outbox are built in. |

The details and numbers are in `docs/workflow.md`, `docs/the-stack.md`,
`docs/architecture.md` and `CHANGELOG.md`.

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

1. **Node, git and the agent CLI** - asks whether to run Hermes (the default) or Cline, checks it and the tools on your PATH, and offers to install any missing one (`brew install git`, `npm i -g cline`, or the official Hermes installer script) instead of only printing instructions. With Hermes it also asks whether the agent may control this computer with **CUADriver (Computer Use)**: it checks or installs the pinned `cua-driver` through `hermes computer-use install`, reports the macOS Accessibility and Screen Recording grants (printing `hermes computer-use permissions grant` when they are missing), saves `COMPUTER_USE=true|false`, and enables the `computer_use` toolset in the bridge's Hermes profile and the default profile. Cline setups skip it and save `COMPUTER_USE=false`; if the driver cannot be installed the value is turned off with the command to rerun later.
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
7. **The models** - where the thinking happens (OpenRouter, a local model, or both),
   then the two picks, both defaulting to the #1 model by weekly tokens on
   [OpenRouter's rankings](https://openrouter.ai/rankings) (checked against the live
   model list at setup; falls back to `deepseek/deepseek-v4.1-flash-1214` only if
   the rankings page cannot be read):
   the model that **writes the code**, and the model that **sorts the queue**. Any
   other id can be typed, and `REASONING_EFFORT` is chosen here too. OpenRouter keys
   are checked against `/key`. For a local model the wizard asks **which local
   engine** - Ollama, **Magnitude**, or another OpenAI-compatible server (LM Studio,
   vLLM, llama.cpp) - fills in that engine's base URL (`http://127.0.0.1:10100/inference`
   for Magnitude; a bare host is named with the right path when it is wrong), asks
   the server through `/v1/models`, offers to start Ollama (native login service or
   Docker) or Magnitude when nothing answers, and downloads the chosen local model
   when it is not on the server yet (`ollama pull`, or `magnitude models pull`).
8. **The rules** - every workflow rule you might want to change: tasks open at
   once, whether the next task starts on its own, how often tasks may update
   automatically, whether a merge needs "ship it", whether the gate must pass,
   commit message style, branch prefix, daily caps on tasks and agent minutes, and
   the **daily spend limits** in USD (`DAILY_SOFT_USD`, `DAILY_HARD_USD`). A re-run
   shows what you picked last time.
9. **Behaviour** - task timeout, the time each day the queue is sorted, gate
   output in chat, evidence folder (always `.evidence/` in the queue repo), log
   level, context compaction, output-token caps - and **voice notes**: `make wizard`
   checks for `whisper-cli` and `ffmpeg`, offers to install missing Homebrew packages
   (`brew install whisper.cpp ffmpeg`), asks for the Whisper model and language,
   downloads that model once into `~/.config/gatelane/models`, and turns voice off
   (with the manual command) if the tools still cannot be installed.
10. **A summary to confirm** - then it writes `.env` with `0600`, and offers to
    build a local **CodeGraph** index (`.codegraph/`) for each work repo so the
    agent can search symbols and call paths with fewer tokens; saying yes when
    `codegraph` is missing offers `npm i -g @colbymchenry/codegraph`, and the MCP
    server is wired into the chosen agent (`codegraph_explore` auto-approved in
    Cline, or `hermes mcp add`). Then it runs `doctor`, and asks whether to start the bridge now.

Re-run `make wizard` any time; it reads the existing `.env` and only asks what
you want to change.

## What you get

| Piece | What it does |
|---|---|
| `scripts/wizard.mjs` | The interactive setup. Every value, checked live, ending in a working `.env`. |
| `bridge/` | Zero-dependency Node bridge: long-polls Telegram, runs `cline` in a repo, sends the answer back. Text, photos, approvals. |
| `.clinerules` | The workflow the agent lives by: one task at a time, a branch per task, tests before review, never commit to `main`. |
| `.gatelane/harness/` (optional) | A harness2-style harness beside the queue: always-on system prompt, guardrails, memory and tool guidance plus skills, subagents and scripts loaded by path. |
| `.codegraph/` (optional) | A local CodeGraph index of a work repo. When present, the task prompt points the agent at the `codegraph_explore` MCP tool before `grep`; `make wizard` can create it and wire the Cline MCP settings. |
| `tools/harness2/`, `make tune` | Harness2's Propose-Probe-Compose loop over queue tasks in sandbox clones; a refined harness is adopted only when the gate passes. Python sidecar bootstrapped with `uv` on first run. |
| `docs/workflow.md` | The queue: `Approved for Execution`, `In Progress` (cap 1), `Done`, `Backlog`, and the commands `start N`, `approve 1,4`, `done 1`, `add A`, `add+approve A`. |
| `docs/the-stack.md` | The models we use, the fallback order, and when a local model is good enough. |
| `stack/` | `docker compose` for a local model (Ollama) and the env it needs. |
| `bridge/src/voice.mjs` | Local voice notes and spoken replies: Telegram voice notes are transcoded with `ffmpeg` and transcribed by `whisper-cli` (whisper.cpp) on this machine (the model comes from the free `gatelane-models` repo), and answers can be spoken back with `say`/`espeak-ng` (`voice on`). Spoken commands work like typed ones. |
| `bridge/src/local.mjs` | The local engines Gatelane can point at - Ollama, Magnitude (`/inference`), or any OpenAI-compatible server - with the right base URL and how to start each. |
| `scripts/prune.mjs` | `make prune`: removes local Cline session folders and logs older than `PRUNE_DAYS` (default 7); running, recent, and queue-referenced sessions are kept. |
| `scripts/doctor.mjs` | Checks token, chat id, model key, `cline`, `git`, repo access, the local engine, `whisper-cli`/`ffmpeg`, the CUADriver binary and its macOS permissions, and disk space, with a fix for each failure. |
| `bridge/src/watchdog.mjs`, `scripts/watchdog.mjs` | `make watchdog`: checks each bridge for a chat session that needed an auto-reset, a dead bridge process, a corrupt state file, a Telegram flood wait in progress, queued replies stuck after it ended, or a last answer of "Stopped before answering."; silent when healthy. Every bridge also gets this as a persistent 15-minute Hermes gateway cron. |
| `bridge/src/computer-use-setup.mjs` | The wizard's CUADriver (Computer Use) step: checks or installs the pinned `cua-driver` through Hermes, reads the macOS Accessibility and Screen Recording grants, and enables the `computer_use` toolset in the bridge's Hermes profile. |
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

## The default model

Both models default to the #1 model by weekly token usage on
[OpenRouter's rankings](https://openrouter.ai/rankings), read live at setup and
switched daily by the best-model check. On 2026-12-28 that is
`deepseek/deepseek-v4.1-flash-1214`, the current Flash release. Rates are in
`docs/the-stack.md`.

It is also, at OpenRouter's published rates on 2026-12-07, the cheapest thing holding
that spot: **$0.02 per million input tokens and $0.20 per million output tokens**.
A task that reads 600k tokens and writes 20k costs about **$0.016**; the same task on
Claude Sonnet 4.5 ($3.00/$15.00 per million) is about **$2.10**, and on GPT-5
($1.25/$10.00) about **$0.95** - 60 to 130 times more. That is why it is the default
for both coding and sorting. Rates and rankings both move: `openrouter.ai/models`
and `openrouter.ai/rankings` are the pages to check before you change it.

Nothing is pinned, though: the wizard lists a shortlist, accepts any model id, and
the two pages above are where to check before changing the default.

**Daily best-model sync.** Once a day after `MODEL_SYNC_TIME` (default `03:00`
local), each running bridge reads OpenRouter's public
[rankings](https://openrouter.ai/rankings) page (the leaderboard JSON-LD: the #1
model by weekly token usage), checks it is still in OpenRouter's live model list,
and switches every model setting on the machine to it: every bridge `.env` on
this machine (the checkout's and the paid bridges under
`~/.config/gatelane/bridges/`), Cline's provider settings, and Hermes's
`model.default`. The running bridge updates its own router and starts a fresh
chat session on the next message because the model signature changes. If the
page or the model list cannot be read, or the model is not offered, nothing
changes and the check retries later. A Telegram message goes to each bridge's
chat only when the model actually changed; `best model` in the chat (or
`make model-sync`) runs the check immediately. `AUTO_MODEL_SYNC=false` turns it
off. State lives in `.gatelane/model-sync.json` in the queue repo.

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
file on start (`CLI_MAX_OUTPUT_TOKENS`). With `AGENT_CLI=hermes` the same harness
runs the agent: the rule digest and ledger are in the prompt, Hermes is told about the
same batched tool runner, chat listens to `stream-json` for tool steps and token usage
and rotates with a compacted handoff at `SESSION_MAX_TURNS`/`SESSION_MAX_INPUT_TOKENS`,
keep-going nudges continue a stopped turn on the same Hermes session, and
`--ignore-rules` keeps Hermes from loading `AGENTS.md` a second time. Voice notes are
handled separately, on this machine, for either agent - see
[Voice notes](#voice-notes-transcribed-on-this-machine).

Every chat answer and task result also ends with a compact footer naming the
model that answered and today's spend:
`today usage: 1,500 in / 250 out · $0.0035 · deepseek/deepseek-v4.1-flash-1214`.
It is read from the local daily ledger (`.gatelane/cost.json`, updated from
Hermes's `--usage-file` and Cline's usage events), so it costs no model tokens.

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
| `ALLOW_DIRTY_TREE` | `true` | a dirty work tree does not stop `start`; set `false` to refuse that start |
| `MERGE_REQUIRES_APPROVAL` | `true` | a finished branch waits for "ship it" |
| `AUTO_SHIP` | `false` | the opposite of the row above; both are shown so nothing is implicit |
| `REQUIRE_GATE` | `true` | a task is not done unless its gate passes |
| `CONVENTIONAL_COMMITS` | `true` | commit messages get a `feat:`/`fix:` prefix |
| `BRANCH_PREFIX` | `agent/` | every task branch |
| `SORT_TIME` | | unused: reply `sort now` when you want the queue reordered |
| `TASK_TIMEOUT_MINUTES` | `0` | how long one task may run before it is killed; `0` means no limit, the task runs until it is done |
| `CHAT_TIMEOUT_MINUTES` | `0` | how long a chat message may work before it is killed; `0` means no limit, the turn keeps going until the job is done |
| `HEARTBEAT_MINUTES` | `5` | while a chat turn or task runs, post a separate `Still working: … · step · elapsed` message this often so the chat notifies you; `0` turns it off |
| `MODEL_ORDER` | `openrouter` | provider fallback order (`openrouter`, `local`, `local,openrouter`). A provider that fails is skipped while it cools down and the next one answers: a 429/5xx waits longer each time up to half an hour, a refused key rests for an hour and says which |
| `REASONING_EFFORT` | `high` | reasoning effort for the coding/chat model (`none`/`low`/`medium`/`high`/`xhigh`); queue sorting and titles turn reasoning off |
| `AUTO_MODEL_SYNC` | `true` | once a day after `MODEL_SYNC_TIME`, read OpenRouter's rankings and switch every bridge on this machine (coding, sorting, Cline settings, Hermes default) to the #1 model by weekly token usage; a failed check changes nothing; `false` disables |
| `MODEL_SYNC_TIME` | `03:00` | local time of day for the model check (`HH:MM`); it runs at most once a day, and the chat command `best model` or `make model-sync` runs it now |
| `SESSION_MAX_TURNS` | `25` | chat turns before the bridge starts a fresh session (Cline hub or Hermes) with a handoff note; `0` never rotates |
| `SESSION_MAX_INPUT_TOKENS` | `100000` | largest single-request context allowed in a chat session; reaching it rotates with a short recap; after three mid-turn rotations the fresh session finishes the turn with Cline compaction; `0` disables |
| `CHAT_MAX_OUTPUT_TOKENS` | `16000` | cap per chat model call, covering reasoning tokens too; `0` = model default |
| `CLI_MAX_OUTPUT_TOKENS` | `16000` | cap per Cline CLI model call, applied to the provider settings file on bridge start; `0` = model default |
| `VOICE_TRANSCRIBE` | `true` | transcribe Telegram voice notes locally with `whisper.cpp`; `false` only saves the audio file |
| `VOICE_MODEL` / `VOICE_LANGUAGE` | `base.en` / `en` | local ggml Whisper model and spoken language; the model is cached from the free `gatelane-models` GitHub repo |
| `VOICE_MODEL_MANIFEST` | GitHub `model.json` | where the split model manifest is fetched once; override for a self-hosted or local model |
| `VOICE_REPLY` | `false` | answer with text plus a local voice note, spoken with `say`/`espeak-ng` and converted by `ffmpeg`; also toggled in chat with `voice on` / `voice off` |
| `VOICE_REPLY_VOICE` / `VOICE_REPLY_RATE` | system voice / `180` | macOS `say` voice and words per minute for spoken replies |
| `COMPUTER_USE` | `true` with Hermes | let the Hermes agent see the screen and use the mouse and keyboard through CUADriver (local, free); the wizard installs `cua-driver`, enables the `computer_use` toolset in the bridge profile and has macOS prompt for Accessibility and Screen Recording; Cline setups store `false` |
| `CHAT_COMPACTION_STRATEGY` | `basic` | Cline compaction inside chat sessions: `basic` (no extra model call), `agentic` (summariser; costs tokens), `off` |
| `CLINE_COMPACTION` | `basic` | compaction passed to the `cline` CLI (`--compaction`) for task and CLI chat runs |
| `TOKEN_SAVINGS` | `on` | harness-side token savings after [MiniMax Code](https://github.com/MiniMax-AI/minimax-code): a long `.clinerules` is sent as the lead of each rule, finished work is kept in a ledger beside the queue (`.gatelane/ledger.json`) instead of in the conversation, rotation handoffs are compacted to the last exchange, and the agent is told about `bridge/src/toolrun.mjs`, a sandboxed script that batches many reads/greps into one short result; `off` sends everything as before |
| `AUTO_REFLECT` | `on` | after every finished task, one small model call may append at most one bounded rule to `.gatelane/harness/` (`guardrails.md`, `LongTermMEMORY.md` or `tool_descriptions/tool_guidance.md`); logged in `.gatelane/tune/reflections.jsonl`; `off` disables |
| `AUTO_TUNE` | `on` | after a failed gate or rework, start `make tune` in the background for that task, throttled by `AUTO_TUNE_HOURS`; `off` disables |
| `AUTO_TUNE_HOURS` | `168` | minimum hours between automatic full harness2 tunes per queue (`0` disables; default is weekly) |
| `CHAT_ENABLE_SPAWN` / `CHAT_ENABLE_TEAMS` | `false` | subagents/teams in chat sessions; off to avoid extra tool schema tokens on every call |
| `KEEP_GOING_NUDGES` | `unlimited` | how many times a turn that stopped early is nudged to continue; `unlimited` keeps going until it finishes or asks for an answer, `0` turns nudging off |
| `RESUME_COOLDOWN_MINUTES` | `180` | the same unfinished work is not auto-resumed again for this long across restarts (`0` always resumes) |
| `PR_MODE` | `false` | push and open a pull request (`gh pr create`); "ship it" merges the PR, and the PR body carries the Gatelane proof card |
| `PR_STATUS_CHECK` | `true` | with `PR_MODE`, post the gate result as the `gatelane/gate` commit status on the PR commit |
| `MAX_TASKS_PER_DAY` | `0` | daily cap on tasks; `0` means no cap |
| `MAX_RUN_MINUTES_PER_DAY` | `0` | daily cap on agent minutes, which is what a run costs in wall time |
| `DAILY_SOFT_USD` / `DAILY_HARD_USD` | `2` / `5` | daily spend limits, read from what your provider says the key spent today (not a price table). At the soft limit the chat asks you to slow down; at 90% of the hard limit it says to rest after this task; at the hard limit nothing new starts until 00:00 and the queue is left as it was. A local model costs nothing |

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
| `help` | the command list, same as the `/` menu (`/start` shows it too) |
| `start N` / `start next` | open approved item N (or the head) and run it |
| `approved short` | the one-line title of each approved task. A title is written when the task is added, and again on this command if an older task does not have one yet. The same list is sent when a task finishes |
| `approved long` | the full task text stored under that title |
| `backlog` / `inprogress` / `done` | that section, one line each. `done 1` still marks an approved task done |
| `approved_add TEXT` / `approved_add_top TEXT` | add that text to the bottom, or the top, of approved. The same pair exists for `backlog`, `done`, and `inprogress` |
| `approve 1,4` | move backlog items to the bottom of `Approved for Execution`, in that order |
| `done 1` | mark approved task 1 `Done` without running it (`mark 1 as done` works too) |
| `delete 3` | remove numbered task(s) from a queue section (`delete task 3 from backlog` works too; approved is the default). Deterministic, no model call, answered even while a turn is busy |
| `ship it` | merge the finished branch into `main`, mark the task `Done` |
| `rework <note>` | re-run the current task with your note |
| `/specify WHAT` | write a spec into `.gatelane/specs/` before any code is written |
| `/clarify [ANSWER]` | ask about, or answer, the current spec's open questions |
| `/plan [NOTE]` | write the approach for the current spec |
| `/tasks [NOTE]` | break the plan into an ordered checklist |
| `/implement` | queue the ready spec as a task and start it |
| `status` | queue counts, running task, last gate result |
| `stop` | kill the running Cline process |
| `new` / `new session` | start a fresh chat session (clears old context) |
| `compact` | rotate the session on the next message, with a short recap of the recent chat |
| `usage` | model, reasoning effort, session turns, context tokens, session token totals and today's spend |
| `voice` / `voice on` / `voice off` / `voice test` | show, turn on, turn off or test spoken replies; the buttons under each answer do the same |
| `retry` | run the last request that failed again (`/retry` works too) |
| `files` | list the files the last task changed |
| `diff` | send the last task's diff as a file |
| `sort now` | re-sort the approved queue |
| `bridges` | every bridge on this machine, how many `MAX_BRIDGES` allows, and which are answering |
| `best model` | check OpenRouter rankings now and switch every bridge on this machine to the #1 model by weekly tokens |
| `enable 2` / `enable all` | start bridge 2, or every bridge that is set up here (`start all bridges` works too) |
| `rules` | print how the workflow is configured right now; `make wizard` changes it |
| `logs` | the tail of the newest run log; `logs file` sends the whole thing |
| `proof` | the latest Gatelane proof card: gate, files, evidence, model and duration; `proof file` sends the markdown file |

Anything else, on every bridge, goes to that bot's own agent session (Hermes
chat or Cline hub), in act mode, the same idea as `cline connect telegram`. Each
bot keeps its own session. Every bot is told to do exactly what you wrote, and
it is given that bot's queue file so a sentence can change the list. Inbound
messages are saved in a per-chat FIFO before Telegram's offset moves, so none is
lost across a crash or restart; a message while it is working steers that same
session. A reply quotes the message you replied to. The reply is edited in
place as it grows, and its status bubble moves to stay under your newest
message. A running turn or task also posts a separate `Still working`
heartbeat every `HEARTBEAT_MINUTES` so the chat notifies you.
`start` and `rework` remain the direct task runs: a branch, the rules, and the
gate.

The spec commands are a pipeline, one stage each: `/specify` drafts the spec
(title, problem, requirements, open questions), `/clarify` folds your answers
in, `/plan` writes the approach, `/tasks` writes the checklist, and
`/implement` queues the spec as a task and runs it. Each stage refuses to skip
the one before it, and a task whose text names a spec file
(`.gatelane/specs/<slug>.md`) will not start until that spec has requirements,
no open questions, a plan and a task list. The specs live in the work repo.

## Voice notes, transcribed on this machine

Send a voice note instead of typing. `ffmpeg` converts the Ogg/Opus note to 16 kHz mono
WAV and `whisper-cli` (`whisper.cpp`) transcribes it locally - no transcription API is
called and the audio never leaves the machine. The ggml model is fetched once from the
free [`gatelane-models`](https://github.com/sahil311289/gatelane-models) repo as
sha256-verified parts (its `model.json` manifest) into `~/.config/gatelane/models/`; the
default is `base.en`.

The transcript is dispatched like typed text:

- A spoken command is normalized to the real one and answered locally, with no model
  call: `status`, `approved tasks` / `show approved`, `show the backlog`,
  `show in progress`, `show the done list`, `start next` / `run the next task`,
  `start 3`, `approve task 3`, `delete task 3` (`delete 3 from backlog`),
  `sort the queue`, `ship it` / `merge this`, `stop`, `retry`, `show the diff`,
  `show the latest logs`, `usage`, `list bridges`, `show changed files`, `show rules`,
  `help` / `commands`, `new session`, `compact`.
- Anything else is the message for the model, on that bot's own session (Cline hub or
  Hermes chat), the same as typing it.

The polite forms are the point: "show me the approved tasks please" becomes `approved`,
and "delete task 3" becomes `delete 3` without an agent turn eating it.

| Setting | Default | What it does |
|---|---|---|
| `VOICE_TRANSCRIBE` | `true` | transcribe voice notes locally; `false` only saves the audio file |
| `VOICE_MODEL` | `base.en` | local ggml Whisper model (`tiny.en`, `base.en`, `small.en`) |
| `VOICE_LANGUAGE` | `en` | spoken language (two-letter code; `auto` only with a multilingual model) |
| `VOICE_MODEL_MANIFEST` | GitHub `model.json` | where the split model manifest is fetched once; override for a self-hosted or local model |
| `VOICE_MODEL_PATH` | `~/.config/gatelane/models/ggml-<model>.bin` | use a model file already on disk |

`make wizard` checks for `whisper-cli` and `ffmpeg` when voice is on, offers to
install missing Homebrew packages (`brew install whisper.cpp ffmpeg`), and downloads
the chosen Whisper model once during setup; if the tools still cannot be installed it
saves `VOICE_TRANSCRIBE=false` with the manual command instead of leaving it broken. If
the model download fails during setup it is retried automatically on the first voice
note. `make doctor` reports both tools. If transcription fails, the saved
file under `.gatelane/inbox/` and the reason are passed to the agent.

### Spoken replies

Answers can be read aloud too, with no paid speech service. `voice on` in the chat
(or `VOICE_REPLY=true` in `.env`) makes each model answer arrive as text plus a
Telegram voice note, spoken on this machine with the system's text-to-speech (`say`
on macOS, `espeak-ng` on Linux) and converted to Ogg/Opus by `ffmpeg`; markdown, code
fences and URLs are stripped first and long answers are cut at a sentence boundary.
`voice off` stops it, `voice` shows whether it is on and the voice in use, and
`voice test` sends a sample now. The toggle is saved in `state.json` and survives
restarts. Because local speech is free, every answer carries the choice underneath:
`Voice reply` for that message and `Voice on (text + voice)` when it is off, or
`Text only` when it is on. A speech failure is logged and never replaces the text.

| Setting | Default | What it does |
|---|---|---|
| `VOICE_REPLY` | `false` | send every answer as text plus a local voice note; `voice on` / `voice off` toggles it |
| `VOICE_REPLY_VOICE` | system default | macOS `say` voice name (e.g. `Samantha`) |
| `VOICE_REPLY_RATE` | `180` | words per minute for `say` |
| `VOICE_TTS_COMMAND` | `say` / `espeak-ng` | override the text-to-speech binary |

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

# restart every bridge (picks up code changes; safe from inside a bridge)
make restart

# check every bridge now: stuck sessions, dead processes, queued replies
make watchdog

# or restart just the free bridge
launchctl kickstart -k gui/$UID/dev.gatelane.bridge

# stop it and leave it stopped
launchctl bootout gui/$UID/dev.gatelane.bridge
```

- systemd: `docs/ops.md#systemd`
- launchd on macOS: `docs/ops.md#launchd`
- cron with a lockfile: `docs/ops.md#cron`

One process, no database. State lives in the queue file and in `~/.cline`. Old local
Cline session folders and logs are cleaned up with `make prune` (`PRUNE_DAYS=7` by
default; `node scripts/prune.mjs --dry-run` previews). Running and recent sessions, and
every session a queue repo's `.gatelane/state.json` still refers to, are always kept.

## Guardrails: it watches itself

A Hermes chat session left wedged behind a lost turn, a silent failure, a dead
bridge process or a Telegram flood wait used to go unnoticed until someone asked
why the bot was quiet. The bridge now handles these itself, and a watchdog reports
what is left:

- **Stuck chat sessions reset themselves.** When Hermes refuses a turn with a lost
  turn behind it (exit 3, "Your message was not sent"), the bridge starts a fresh
  session and resends your message, so a wedged session cannot answer "Stopped
  before answering." forever. A chat turn stopped by `CHAT_TIMEOUT_MINUTES` also
  rotates the session and says how long it ran (`Stopped after N min before
  answering.`), so the abandoned transcript is not re-sent on every later message.
- **A failed turn is never a dead end.** A turn that ends without an answer is
  kept as the last failed request and cleared only by a real answer; the chat says
  `Send /retry or send that again.` (`retry` reruns it). Local runtime error
  details stay in the bridge log, never in the chat.
- **Telegram flood waits are honored.** A 429 `retry_after` is remembered as a
  bot-wide deadline, so sends, edits, the command menu and outbox flushes fail
  fast and stop calling Telegram until it passes; replies stay queued and send
  automatically when it does. The inbound chat FIFO and the outbox are both kept
  in `.gatelane/state.json` and replayed after a restart.
- **The watchdog.** `make watchdog` (or `node scripts/watchdog.mjs`) checks each
  bridge and reports only what needs attention: a chat session that needed an
  auto-reset, a dead bridge process (the service pid, with a pid-file fallback), a
  corrupt state file, a Telegram flood wait in progress (reported once), an outbox
  still stuck after the flood deadline, or a last answer of "Stopped before
  answering." It is silent when healthy.

Every bridge profile gets its own persistent watchdog cron, `Gatelane guardrail
watchdog`, every 15 minutes as a no-agent Hermes gateway job. It checks only that
bridge and delivers to that bridge's own chat, so a report always comes back to
the bot it is about. The wizard and every new bridge profile install it, and it
runs through the launchd/systemd gateway service and the cron ticker, so it
survives restarts.

## Local model instead of OpenRouter

Everything works the same; only the model call changes. `MODEL_ORDER=local` or
`local,openrouter` (local first, OpenRouter as the fallback) is what the wizard writes
when you choose a local model or both.

| Engine | Base URL | Start it |
|---|---|---|
| **Ollama** | `http://localhost:11434` | `make local` (`docker compose`, pulls `qwen2.5-coder:7b`) |
| **Magnitude** | `http://127.0.0.1:10100/inference` | install from [magnitude.dev](https://magnitude.dev), then `magnitude serve` |
| Another OpenAI-compatible server | whatever it listens on (`/v1` is added if missing) | LM Studio, vLLM, llama.cpp, text-generation-webui, ... |

**Magnitude** splits a mixture-of-experts model across VRAM, RAM and SSD, so an ordinary
laptop can run a model several times larger than its memory would hold. Its OpenAI API
lives under `/inference`, not at the bare host - a bare `http://127.0.0.1:10100` answers
404. `make wizard` offers Magnitude by name and fills the base URL in; when nothing is
answering on the port, it offers to start Magnitude and keep it running as a login
service, with no sudo (a launchd agent on macOS, a systemd user unit on Linux, logs in
`~/.gatelane/logs/magnitude.log`). The wizard also runs `magnitude models pull` for the
chosen model when the server does not list it yet. The first request loads the model, so
warm it first with `magnitude models load <model-id>`; and `LOCAL_LLM_MODEL` must be the
exact id from `magnitude models list`. `make doctor` names the engine once it answers.

```sh
cd stack && docker compose up -d       # Ollama: ollama + qwen2.5-coder:7b
make wizard                            # choose "A local model" (or "Both"), then the engine
```

What a local model can and cannot do, the hardware it needs, and the Magnitude details:
`docs/local-llm.md`. What each OpenRouter model costs per task: `docs/cost-model.md`.

## What this is not

- Not a hosted service. It runs on your machine, from your repo.
- Not a sandbox. Cline runs with your permissions; read `docs/security.md`
  before you point it at something you care about.
- Not affiliated with Cline, Telegram, OpenRouter, Ollama, or Anthropic.

## Licence

Gatelane is owned by Zelo LLC. The software is MIT licensed. Copy it, rename it, sell your own version, no attribution needed.
