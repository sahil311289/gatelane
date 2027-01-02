# How Gatelane fits together

Four moving parts, one queue, one process.

```
 ┌────────────┐   long poll    ┌──────────────────────────────┐
 │  Telegram  │◀──────────────▶│  bridge (node, one process)  │
 │  your chat │   text/photos  │                              │
 └────────────┘                │  commands.mjs  → what you said
                               │  queue.mjs     → the task list
                               │  runs.mjs      → the pipeline
                               │  sort.mjs      → order when you ask
                               │  rules.mjs     → how it behaves
                               └───────┬───────────────┬──────┘
                                       │               │
                         spawns        │               │  git
                                       ▼               ▼
                              ┌────────────────┐  ┌──────────────┐
                              │ cline CLI      │  │ queue repo   │
                              │ (the agent)    │  │ work repo    │
                              └───────┬────────┘  └──────────────┘
                                      │ model calls
                              ┌───────▼────────┐
                              │ OpenRouter or  │
                              │ local LLM      │
                              └────────────────┘
```

Two small modules stay beside the pipeline: `voice.mjs` converts a Telegram voice
note with `ffmpeg` and transcribes it locally with `whisper.cpp`, caching the ggml
model from the free `gatelane-models` GitHub repo; it also speaks replies from
the other direction when `voice on` is set in chat, using the system's local
text-to-speech (`say` on macOS, `espeak-ng` on Linux) and `ffmpeg` to make the
voice note, with no paid speech API. Spoken replies cost nothing, so every
answer also carries inline buttons offering both choices: `Voice reply` for
that message, `Voice on (text + voice)` for every answer, and `Text only` to
switch back. `cli-config.mjs` writes the CLI
output cap (`maxTokens`) into Cline's provider settings file on start, since the
CLI has no `--max-tokens` flag. Both keep the single-process shape and need no
external API key. `model-sync.mjs` is the daily best-model check: after
`MODEL_SYNC_TIME` (default `03:00`) it reads OpenRouter's rankings leaderboard and
switches every bridge on the machine (`.env` files, Cline settings and Hermes's
`model.default`) to the #1 model by weekly tokens; a failed read changes nothing.
`best model` in the chat or `make model-sync` runs it on demand.

`proof.mjs` turns each run into a markdown proof card (task, gate, files,
evidence, model, duration) stored under the queue repo's `.gatelane/proofs/` and
used as the PR body. `harness.mjs` reads an optional harness2-style harness
directory from the queue repo's `.gatelane/harness/` and renders its always-on
files inline and its skills, subagents and scripts by path (see `workflow.md`).
`agent-session.mjs` runs one headless agent turn for `tools/harness2`, the
Python sidecar behind `make tune`: harness2 proposes and probes harness edits in
sandbox clones and the repo's gate decides whether the refined harness is
adopted. `codegraph.mjs` detects a local CodeGraph index (`.codegraph/`) in the
work repos and returns the task-prompt note that steers the agent to the
`codegraph_explore` MCP tool; the wizard uses the same module to index repos and
merge the MCP server into the Cline CLI settings, and `buildPrompt` renders the
note as `# Code graph` only when an index exists. `computer-use-setup.mjs` is
the wizard's CUADriver (Computer Use) step: it checks or installs the pinned
cua-driver binary through `hermes computer-use install`, reads the macOS
Accessibility and Screen Recording grants, and turns the `computer_use` toolset
on for the bridge's Hermes profile (`hermes tools enable computer_use`), so the
agent can see the screen and use the mouse and keyboard without leaving the
chat. `cli.mjs` is the headless driver for the same commands when
there is no Telegram bot: it builds the same context and calls `handleCommand`,
so queue, rules, gates and proof stay one implementation.

## The one rule everything follows

The queue file is the source of truth. A task exists in exactly one of four
sections, and every command is a move between them:

```
Backlog ──approve──▶ Approved for Execution ──start──▶ In Progress ──ship──▶ Done
```

Nothing is invented by the bot: `start` takes the head of the approved list, and
a task only reaches Done when you say "ship it" (or `AUTO_SHIP=true` says you do
not want to be asked).

## A task, step by step

1. **Pick.** `start next` reads the queue (or your Jira/GitHub source) and takes
   the first approved task.
2. **Fetch.** Each selected repo fetches from GitHub and fast-forwards its base
   branch when the checkout is clean. A diverged base stops the start.
3. **Branch.** `agent/<slug-from-the-title>` is created from your base branch, or
   checked out if it already exists, so a rework continues where it stopped.
4. **Prompt.** A picked task gets the repo's `.clinerules`, the optional
   harness2-style harness in the queue repo's `.gatelane/harness/`, a `# Code graph`
   note when a repo has a `.codegraph/` index, the branch and the
   gate command in one prompt (`cline.mjs: buildPrompt`). A conversation is the
   user's words on a hub session. Every bridge uses the same instruction: do exactly what the user says. The session can see that bot's queue file.
5. **Run.** The conversation uses one act-mode hub session per bot.
   A dropped hub socket is reopened and the same message is sent again. When the
   hub stays down, the same turn runs as `cline --act --auto-approve true --json`
   with that one instruction. A picked task runs `cline --cwd <repo> --model … --auto-approve true --json`
   with a timeout that kills the whole process group if it hangs.
6. **Gate.** `GATE_COMMAND` runs in the repo. A red gate stops the task from
   committing when `REQUIRE_GATE=true` (the default).
7. **Commit and push** on the task branch only — never on the base branch.
8. **Report.** The chat gets what was done, whether the gate passed, and the
   queue counts. The agent log, including token counts, stays in the run log.
9. **Ship.** `ship it` merges into the base branch and writes the Done record with
   the merge commit's branch name.

## Why the queue lives in its own repo

The queue is the thing you edit most and it is not code. In its own repo it
commits separately, your work repo's history stays about the work, and one queue
can drive several repos if you want that. Set `QUEUE_REPO`; leave it empty and the
queue sits in the work repo. When the queue is its own repo and `QUEUE_PUSH=true`,
the bridge pulls its base branch (usually `main`) before it listens, so a restart
starts from the remote queue. `QUEUE_PUSH=false` keeps those commits on this
machine, and a restart reads the folder as it is. The same start fetches every
selected work repo and fast-forwards its base branch when the checkout is clean,
so a restart is not sitting on a stale `main`.

## Where state lives

| State | Where |
|---|---|
| tasks | the queue file (or Jira/GitHub) |
| your answers | `.env`, mode `0600` |
| agent sessions | `~/.cline` (Cline's own store) |
| screenshots, videos and media | `EVIDENCE_DIR` (`.evidence/`) inside the queue repo, one folder per branch, gitignored there and posted to the chat |
| bridge logs | `logs/` |
| the poll offset, seen messages, sessions, rotation signatures, session/task token usage, inbox/outbox, last resume and failed request | `.gatelane/state.json` in the queue repo |
| the daily model check's last run, chosen model and rank | `.gatelane/model-sync.json` in the queue repo |
| the per-bot-token pid lock | `~/.config/gatelane/locks/bot-<hash>.lock` |

Nothing is in a database, so a restart is always safe: a message that arrived
while the process was down is handled when it comes back. If a task was
unfinished, the model looks at it and resumes on its own, except the same work is
not resumed again inside `RESUME_COOLDOWN_MINUTES`. Chat sessions rotate on turn
count, context tokens, or a config/model change, with a short handoff; the hub and
CLI both use deterministic `basic` compaction. One process per bot token is
enforced by the lock so two pollers cannot split updates.
