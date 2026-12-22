# Changelog

Newest first. Dates are the day the change landed on `main`.

## Unreleased

### Added

- **Daily usage cost, in the terminal and in Telegram, with no model tokens.** Every task, CLI chat turn and hub chat turn adds its recorded tokens, calls and known cost to `.gatelane/cost.json` for that date beside the queue, so the day's figure survives session rotation and restarts and starts at zero again at midnight. `usage` in Telegram, `make cli ARGS='usage'` (also `gatelane usage`), and `status` in both show the `today usage` line. Every other terminal output and Telegram reply (commands, chat answers, task results, acks and heartbeats, including edited live bubbles) carries a compact footer with today's tokens and cost: `today usage: 1,500 in / 250 out · $0.0035`. Reading and showing it is local file work: no agent or model call is made.
- **Hermes as an agent CLI, with the same features as Cline.** `make wizard` asks whether to run Cline or Hermes (`AGENT_CLI=cline|hermes`), checks the chosen binary, and when Hermes is picked sets its `model.provider` and `model.default` with `hermes config set`. Hermes tasks run one-shot with a usage file; Hermes chat keeps a named session, parses `stream-json` for tool steps and token usage, rotates at `SESSION_MAX_TURNS`/`SESSION_MAX_INPUT_TOKENS` with the same summarised handoff as the Cline hub, and gets `KEEP_GOING_NUDGES`, `/usage`, `/new`, compacted handoffs, the rulebook digest, working-state ledger and batched tool runner (`TOKEN_SAVINGS`), and local `whisper.cpp` voice notes. `--ignore-rules` stops Hermes loading `AGENTS.md` twice while the chat prompt still carries the repo rules. `make doctor` checks the selected agent binary.
- **Token savings in the harness**, after [MiniMax Code](https://github.com/MiniMax-AI/minimax-code): (1) programmatic tool calling - `bridge/src/toolrun.mjs` runs a small sandboxed script (no `process`, no `require`, 2s timeout, 4KB return cap) with `read`, `grep`, `glob`, `list`, `store` and `load`, so many reads and greps come back as one short result instead of one tool call per turn; (2) a session-local `store`/`load` kept in `.gatelane/toolstore.json`; (3) a working-state ledger at `.gatelane/ledger.json` beside the queue that records each finished run (task, branch, gate, commit, files, note) and is injected into the next prompt as "Working state", plus compaction of a rotation handoff to the last exchange and one line per older turn; (4) progressive disclosure of a long `.clinerules` as the first sentence of each rule's lead plus a pointer to the file. All deterministic (no extra model call) and switchable with `TOKEN_SAVINGS=off`. `node bridge/src/efficiency-bench.mjs --repo <path>` measures the same workloads with and without: over this repo, 531k to 57k estimated tokens across 30 task prompts, a 20-turn chat handoff and an 8-file survey (cl100k-style estimates, not a provider bill).
- **Spec-first workflow.** `/specify`, `/clarify`, `/plan`, `/tasks` and `/implement` write a spec into the work repo's `.gatelane/specs/<slug>.md` before any code is written, one stage per command, and each stage refuses to skip the one before it. A task whose text names a spec file cannot start until that spec has requirements, no open questions, a plan and a task list. The spec written last is tracked by `.gatelane/specs/.current`, so the next command always acts on it even on filesystems that stamp whole seconds.
- **Gatelane proof cards.** Every task run writes a markdown proof under the queue repo's `.gatelane/proofs/<branch>.md` with the task brief, commit, gate command and result, changed files, evidence names, model and duration. With `PR_MODE=true` the proof becomes the pull request body (and is refreshed on rework), and `PR_STATUS_CHECK` (default `true`) posts the gate result as the `gatelane/gate` GitHub commit status. `proof` (and `proof file`) in Telegram returns the latest card, and finished-task buttons include a Proof shortcut.
- **Headless CLI.** `node bridge/src/cli.mjs` (or `make cli ARGS=...`) runs Gatelane without Telegram: `run next`, `run N`, `run "task text"`, `status`, `approved`, `proof`, `ship` and `rules`, with `--repo`, `--queue`, `--file`, `--gate`, `--base`, `--model`, `--no-pr` and `--no-sync` flags. The CLI exits non-zero when a run's gate fails, so it can be a CI step. `bridge/package.json` exposes a `gatelane` bin. See `docs/cli.md`.
- Local Telegram voice commands: voice notes are transcoded from Ogg/Opus with `ffmpeg` and transcribed on this machine by `whisper.cpp`, so a spoken `status` or `start next` is dispatched like typed text. The ggml `base.en` model is hosted in the free public [`gatelane-models`](https://github.com/sahil311289/gatelane-models) GitHub repo as sha256-verified parts and downloaded once into `~/.config/gatelane/models/`; no external transcription API is called. `VOICE_TRANSCRIBE`, `VOICE_MODEL`, `VOICE_LANGUAGE`, `VOICE_MODEL_MANIFEST` and `VOICE_MODEL_PATH` configure it, and `make doctor` checks both `whisper-cli` and `ffmpeg`. Choosing voice in `make wizard` checks both tools, offers to install missing Homebrew formulas (`brew install whisper.cpp ffmpeg`), verifies them afterward, and saves `VOICE_TRANSCRIBE=false` with the manual command if installation is declined or fails.
- CLI output cap: `CLI_MAX_OUTPUT_TOKENS` (default 16000, falls back to `CHAT_MAX_OUTPUT_TOKENS`) is written as `maxTokens` into Cline's `providers.json` for the `CLINE_PROVIDER` entry on bridge start, because the Cline CLI has no `--max-tokens` flag. Task and CLI chat calls now get a per-call ceiling like hub sessions; `usage` shows both caps.
- Richer live activity: the chat status line shows the latest reasoning snippet before text arrives (`Thinking: …`), numbered tool steps (`Step 2: run command · 14s`) with elapsed time, and the task progress bubble parses the agent's JSON stream for the current tool and latest activity text instead of sticking on the first tool name.
- More inline buttons: finished and stopped tasks offer `Rework tests`, `Rework review` and `Rework simplify` presets (mapped to safe callback commands), `approved` offers `Start 1/2/3` shortcuts, `status`/`usage`/`logs`/`ship`/`diff` carry `Approved`, `Usage`, `Stop`, `Start next`, `Retry` and `Diff` as appropriate.
- `make prune` cleans old local Cline session folders and log files (`PRUNE_DAYS`, default 7; `node scripts/prune.mjs --dry-run` previews). It keeps running/recent sessions and every session id referenced by a queue repo's `.gatelane/state.json`, so active bridge sessions are never removed.
- The coding/chat model runs at `REASONING_EFFORT=high` by default, set by the bridge for both the Cline CLI (`--thinking`) and hub sessions (`reasoningEffort`), so it no longer depends on whatever Cline's `/model` last chose. Queue sorting and task titles use the same model with reasoning off, because reasoning tokens count against `max_tokens` and could consume a small JSON budget before any answer appeared. `usage` in the chat shows the model, effort, session turns and daily spend.
- A chat session rotates after `SESSION_MAX_TURNS` (default 25) turns with a handoff note, stopping the 1,000+ message sessions that re-sent hundreds of millions of input tokens. `/new` (or `new`) clears a session on demand. A session created with a different model or reasoning effort is replaced automatically (its signature is kept in `.gatelane/state.json`), so switching models does not silently keep an old-model transcript. `CHAT_ENABLE_SPAWN` and `CHAT_ENABLE_TEAMS` default to `false` for chat sessions to keep the tool schema and prompt small.
- Telegram reliability: sends and edits retry a 429 once and retry 5xx/dropped connections with a short backoff; a reply that still cannot be delivered waits in the durable outbox and is sent when Telegram answers again. `409 Conflict` is reported as another process polling the bot token. Long poll is 25s with a 30s abort and the reconnect backoff caps at 15s.
- Markdown is rendered as Telegram HTML, long answers split without breaking a code fence, and a markup rejection falls back to plain text for that chunk. Replies are threaded under the message that asked for them, get a typing indicator and a reaction, and a task run shows a live progress bubble plus the model's summary and gate output.
- Inline buttons: after a task finishes `Ship it`, `Diff`, `Status`; on `status` `Start next` and `Stop`; on `approved` `Start next` and `Status`. Callback queries answer in the bridge.
- Photos sent to the bot are downloaded and attached to the session as images; documents and voice notes are saved under `.gatelane/inbox/` and named in the prompt.
- Durable inbox and outbox fields in `.gatelane/state.json`; state is written atomically. A message fetched before a crash is replayed from the inbox, and an undelivered reply is sent after restart.
- `KEEP_GOING_NUDGES` now defaults to 1 for a cloud model (was 3); a last-line question counts as asking, without needing the `WAITING ON YOU` marker. `CHAT_TIMEOUT_MINUTES` is enforced on hub turns (previously dead) and used for CLI chat fallback.
- A session that crosses `SESSION_MAX_INPUT_TOKENS` mid-turn is aborted and continued automatically in a fresh session with a short handoff (up to 3 times per message); a `/compact` or other rotation handoff uses a cheap sort-model summary (reasoning off) when available, falling back to the last few turns.
- Cline CLI task and CLI-chat token usage is now read from the JSON usage events, counted per session and per day (`taskUsage` in state), shown in the task reply and on `usage`; `RESUME_COOLDOWN_MINUTES` (default 180) stops the same unfinished work being auto-resumed again on every restart.
- A per-bot-token pid lock stops two bridges polling the same token (409 Conflict); `retry` / the `Retry` button reruns the last failed request; a finished task reply replaces its progress bubble instead of sending a second message; evidence posts videos (`sendVideo`) and groups multiple photos into an album (`sendMediaGroup`); voice notes are transcribed locally, or saved with the reason if transcription fails.
- Session budget controls: `SESSION_MAX_INPUT_TOKENS` (default 100000) rotates a chat session as soon as a model request carries more context, `/compact` rotates on the next message with a recap of the last exchanges, `CHAT_MAX_OUTPUT_TOKENS` (default 16000) caps each chat model call including reasoning, and both chat sessions and the Cline CLI now run deterministic `basic` context compaction (`CHAT_COMPACTION_STRATEGY`, `CLINE_COMPACTION`). Chat and task instructions ask for concise replies instead of pasting files/logs. Per-session token totals and context size are kept in state and shown by `usage`.
- `make doctor` reports free disk space and validates `REASONING_EFFORT`, `SESSION_MAX_TURNS`, `SESSION_MAX_INPUT_TOKENS`, `CHAT_MAX_OUTPUT_TOKENS`, `CLI_MAX_OUTPUT_TOKENS`, `CHAT_COMPACTION_STRATEGY`, `CLINE_COMPACTION`, `RESUME_COOLDOWN_MINUTES` and the local `whisper-cli` voice tool.

- A provider that fails is skipped while it cools down, and the next provider in `MODEL_ORDER` answers, so one rate-limited provider no longer costs a task. A 429 or a 5xx waits longer each time it repeats, up to half an hour; a refused key rests for an hour and says which.
- Two daily money limits, `DAILY_SOFT_USD` and `DAILY_HARD_USD`, asked for by the wizard. The spend is the figure the provider reports for the key, not a price table. At the soft limit the chat says to slow down for the day; at 90% of the hard limit it says to rest after this task; at the hard limit nothing starts until 00:00 and the queue is left exactly as it was.
- After a restart, the model looks at the current unfinished task and resumes it. A task still in progress counts, and so does a turn that was running when the process stopped. A new task still starts only when you ask.
- `/backlog`, `/inprogress`, and `/done` show that section. `/approved_add` and `/approved_add_top` add the rest of the message to the bottom or the top of approved. Backlog, done, and in progress have the same pair. `done 1` still marks an approved task done.

### Fixed

- Restarting bridges no longer uses `launchctl bootout`: an agent running inside a bridge restarted every bridge with a bootout loop, which killed its own host bridge and interrupted the command before `bootstrap` ran, leaving all four bridges unloaded. `make restart` (`scripts/restart.mjs`) restarts every bridge from a detached worker with `launchctl kickstart -k` on macOS and `systemctl --user restart` on Linux, keeps each job loaded so an interrupted caller cannot strand it, bootstraps a bridge that was already booted out, refreshes its pid file, and restarts the free bridge last. `launchctl bootout` is now only used to leave a bridge stopped, and `docs/ops.md` no longer recommends bootout+bootstrap for a restart.
- A Hermes chat turn cut off before its final event (timeout or signal) no longer sends the raw `stream-json` trace (`tool_use` / `tool_result` JSON lines, split across 8-10 Telegram messages) as the answer. Only `text` and `result` events become speech; a stream with none reports `Stopped before answering` instead, and plain-mode output drops stray protocol lines and `Session:` trailers.
- A message that keeps crossing `SESSION_MAX_INPUT_TOKENS` no longer ends with `That failed: the context limit was reached repeatedly in one message; stopped`. The bridge still rotates up to three times per message; after that the fresh session finishes the turn (Cline's own `basic` compaction trims the context) and the next message rotates as usual.
- Spoken queue commands no longer get steered into a long-running agent turn: `approved tasks`, `show approved`, `what are the approved tasks`, backlog/in-progress/done lists, `approve task 3`, `sort the queue`, `show rules`, `show changed files` and `list bridges` normalize to their local commands. `delete task 3` (and `delete 3 from backlog`, `remove approved task 2`) is now a deterministic `/delete` queue command handled without a model; before, there was no delete command, so the phrase became agent work. Both are answered immediately even while a chat turn is busy, and `make help`/`/help` documents the new command.
- Ogg/Opus voice notes from Telegram failed inside `whisper-cli`; they are now converted to 16 kHz mono WAV with `ffmpeg` first (falling back to the original file when `ffmpeg` is absent).
- `/stop` and `stop` answered `[object Object]`: the handler wrapped an already-wrapped reply. The stop reply now reaches the chat. A chat message sent while a `start` task was running was answered "Steering current task." and then swallowed because `pendingSteer` was only read by chat turns; it is now queued and handed to the model when the task finishes.
- A photo, document or voice note sent to the bot was silently ignored when it had no caption; it is now downloaded, attached or saved, and answered.
- A long command with an LLM call (`approved` listing with untitled tasks, `sort now`) blocked the poll loop; those now run off the poll loop. Instant commands no longer send a redundant `On it:` message before their answer.
- A chat turn that did work and then stopped without asking anything is continued on the same session instead of going quiet. The model ends a message with `WAITING ON YOU` when it needs an answer; that line is stripped before the message reaches the chat. A local model is continued without a limit because it costs nothing to run; a cloud model gets one nudge (`KEEP_GOING_NUDGES`), then the chat is handed back with a note.
- When a Cline session has to be replaced, the work continues from the repository instead of starting cold: the first message in the new session says so.
- A model reply that dies while its body is still being read is sent again on the same session. The chat does not show the raw socket error.
- A dropped Telegram poll, Cline hub socket, or closed session reconnects on its own. The same message is carried out after the reconnect, including after sleep or a laptop restart. A hub that stays down still falls back to the CLI.
- A closed Cline session is replaced. The next message opens a new session and is carried out, including when the queue calls that work finished or out of scope.
- A task commit leaves `.gatelane` out, so shipping can check out the base branch after the bridge rewrites its state.
- A sentence is not a queue command. `add`, `add to approved`, and `add to the top of approved` go to the model as typed. The model is told to do exactly that, and the session can see the queue file. The one-word menu commands stay: `start`, `approve 1,4`, `done 1`, `ship`, `status`, and the rest.
- `bridges` and `enable N` answer with the bridge list and the pid again. The reply was wrapped twice, so the chat showed `[object Object]` and a bridge could not be started from the chat at all.
- Phrases are no longer matched against a keyword list before the model is asked. A sentence goes to the chat's Cline session.
- Every bridge tells its session to do exactly what the user wrote. A second message while one is running steers that same session.
- Talking to the bot returns the model's own reply. The queue counts stay on `status`.
- The "On it" note no longer cuts a list off after the first item.
- A task with blank lines stays one backlog entry. The next queue edit no longer drops every paragraph after the first blank line. "add this to approved …" approves the task, and a wrapping quote is not part of the brief.
- Every task is stored as one title line and a brief, in every section. Adding, approving, starting, shipping, and sorting all write that shape, so a paste cannot land as a raw block and a later edit cannot drop the brief.

### Changed

- The default model is `deepseek/deepseek-v4.1-flash-1214`, in the wizard, `.env.example` and the docs. Its predecessor stays documented with its own rates so the price difference is visible.
- A sentence is one Cline session for that bot, in act mode. Every bridge uses that rule. Each bot keeps its own session. The instruction is to do exactly what the user wrote. A message while it works steers that session, and the reply is edited in place as it grows. `start` and `rework` are still the direct task runs.
- A dirty work tree no longer stops `start`; set `ALLOW_DIRTY_TREE=false` to refuse that start.
- A chat reply is only the answer to that message. The waiting, done, and backlog lists stay on `status`.
- People can reach Zelo LLC at support@zelo.chat. The README, the quick start, the FAQ, and the security policy list it.
- A new task goes to the bottom of the section it is added to. Approving a backlog item appends it to approved instead of putting it first, so the oldest approved task stays at the head and `start next` does not jump the queue. Done is written newest-last, and the queue summary reads it from the newest record up.
- The wizard asks whether a separate queue stays on this machine or is pushed to origin. `QUEUE_PUSH=false` commits the queue locally. `QUEUE_PUSH=true` pushes it, and creates a private GitHub repo when origin is missing. A missing remote is reported in one line.
- A finished task replies with what was done, the gate, and the queue counts. The agent log, including token counts, stays in the run log and comes back only when you ask for `logs`.
- The extra-bridge price is published: $50 per extra bridge per month. The quantity on the link is how many extra bridges.
- One bot token is the free bridge for this machine, and the license service is what records it. Every other token is recorded there too. Deleting a local file, or copying the install id to another machine, does not mint another seat. An extra bridge cannot take the free slot. A running bridge asks again once a day, and a cancelled subscription stops the extra bridge then. Three days of silence stop it too. `MAX_BRIDGES` can only lower the server cap.
- The website, the license service, and the client papers live in a private repo. This repo keeps the wizard client that asks gatelane.net before it writes a second bridge.
- The docs state that Gatelane is owned by Zelo LLC. Copyright, the trademark, and the warranty disclaimer sit with Zelo LLC. Terms, privacy, the client agreement, the statement of work, and invoices name Zelo LLC, and payment goes to Zelo LLC.

### Added

- `done 1` (or "mark 1 as done") moves approved task 1 to Done without starting a run, so a task that is already built can be closed from chat. The bridge writes the record; the agent still does not touch the queue.
- `enable all` starts every bridge set up on the machine in one reply (`start all bridges` works too). Each one is named with its pid, a bridge that will not start says why, and one above `MAX_BRIDGES` is named and left down instead of being skipped silently. `enable 2` still starts one.
- A picked task is estimated before any edit. One that is too big for the run is split into chunks named A., B., C., and the agent does those chunks in order.
- The wizard names the OpenRouter routing when it asks for the key: cost tier Medium, cheapest provider, service tier default, allowed tiers default flex priority, and the DeepSeek default model. An optional USD budget is saved and checked against the key's credit limit.
- **gatelane.net.** The public site states the free software and the three paid services. Search engines get HTML, a sitemap, and robots.txt. Answer engines also get `/llms.txt` and `/index.md`.
- **Another bridge.** The first bridge stays free. It registers its bot token with the license service and does not open checkout. `make wizard` asks before it creates a second one, and writes it only after a $50/month seat is confirmed. Cancelling stops an extra bridge within a day, including one that is already answering. If the license service cannot be reached, that bridge keeps going for three days and then stops. The check is the license service at gatelane.net, not a second copy of the bridge.

## 0.1.0 - 2026-12-08

First public release. A coding agent you drive from Telegram, with a queue and a
gate between the agent and your main branch.

### Added

- **The wizard.** Ten steps, every answer checked live: tools, bot token via
  `getMe`, chat id read from your next message, the work repo, where the queue
  lives, where tasks come from, two models, the rules, behaviour, then a summary
  and a doctor run. Re-runnable: every saved answer comes back as the default.
- **The bridge.** Long-poll Telegram, one process, no dependencies: chunked
  messages, photos, documents, one-task-at-a-time, background task runs so `stop`
  works mid-run, a heartbeat every five minutes, graceful shutdown.
- **The queue.** Four sections, every command a move between them, edits that
  cannot lose a task, and a queue repo of its own (recommended next to the work
  repo, created and `git init`ed for you).
- **Task sources.** The queue file, GitHub issues (approved label, Projects v2
  column move, `gh pr create` reuse) and Jira (JQL search, transitions by status
  name, issues created from chat).
- **The rules.** Tasks open at once, auto-start next, automatic updates on an
  interval, merge approval vs auto-ship, gate required, conventional commits,
  branch prefix, PR mode, daily caps on tasks and agent minutes - all asked for by
  the wizard, all shown by `rules` in the chat.
- **The daily sort.** Once a day the sorting model orders the approved list and
  stamps the queue, or records today's order for a tracker. No re-sorting until
  tomorrow; `sort now` overrides.
- **Safety.** Refuses a dirty work tree, blocks a commit that looks like a secret,
  kills a hung agent, never commits to the base branch, never merges without
  approval by default.
- **Ops.** systemd, launchd and cron recipes, per-run logs (`logs`, `logs file`),
  `make doctor` with a fix for every failure, and `make smoke` - the whole loop end
  to end with a fake Telegram, a throwaway repo and a fake agent.
- **Docs.** quickstart, architecture, workflow, the-stack, integrations,
  local-llm, cost-model, telegram-setup, ops, security, troubleshooting, faq.
- **CI.** Node 20/22/24: lint, 150 tests, and the end-to-end smoke on every push.

### Notes

- Both models default to `deepseek/deepseek-v4.1-flash-1017`, the top model by
  usage on OpenRouter at the time of release and the cheapest thing in that spot.
- MIT. The brand is not the code: see `TRADEMARK.md` before you use the name.
