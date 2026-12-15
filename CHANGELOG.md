# Changelog

Newest first. Dates are the day the change landed on `main`.

## Unreleased

### Added

- A provider that fails is skipped while it cools down, and the next provider in `MODEL_ORDER` answers, so one rate-limited provider no longer costs a task. A 429 or a 5xx waits longer each time it repeats, up to half an hour; a refused key rests for an hour and says which.
- Two daily money limits, `DAILY_SOFT_USD` and `DAILY_HARD_USD`, asked for by the wizard. The spend is the figure the provider reports for the key, not a price table. At the soft limit the chat says to slow down for the day; at 90% of the hard limit it says to rest after this task; at the hard limit nothing starts until 00:00 and the queue is left exactly as it was.
- After a restart, the model looks at the current unfinished task and resumes it. A task still in progress counts, and so does a turn that was running when the process stopped. A new task still starts only when you ask.
- `/backlog`, `/inprogress`, and `/done` show that section. `/approved_add` and `/approved_add_top` add the rest of the message to the bottom or the top of approved. Backlog, done, and in progress have the same pair. `done 1` still marks an approved task done.

### Fixed

- A chat turn that did work and then stopped without asking anything is continued on the same session instead of going quiet. The model ends a message with `WAITING ON YOU` when it needs an answer; that line is stripped before the message reaches the chat. A local model is continued without a limit because it costs nothing to run; a cloud model gets three nudges (`KEEP_GOING_NUDGES`), then the chat is handed back with a note.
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
