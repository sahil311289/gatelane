# Changelog

Newest first. Dates are the day the change landed on `main`.

## Unreleased

### Fixed

- The conversation can change any item in any queue section: move it, reorder it, rewrite it, remove it, or mark it done. That includes backlog and done, and a move back out of done. Marking a task done still does not merge.
- Marking the in-progress task done from chat closes that task and leaves the approved list alone. A done action used to apply only to approved numbers, so the reply could say the running task was done while a different task moved. An empty model reply is asked again before a coding run starts.
- `bridges` and `enable N` answer with the bridge list and the pid again. The reply was wrapped twice, so the chat showed `[object Object]` and a bridge could not be started from the chat at all.
- A sentence is a conversation. The model sees the queue and decides whether to talk, start a task, or change the repo. Phrases are no longer matched against a keyword list before the model is asked.
- The model can clear a queue section or remove numbered items in the same reply. That is not handed to the coding agent.
- Chat can change rules, code, and the queue, commit when asked, and look things up, the way the
  direct agent chat did. The prompt no longer forbids those edits, and it does not tell the agent
  to run the test suite unless you ask. A second message while one is running waits instead of
  starting another agent.
- "1 is done", "task 2 finished" and "i finished 3" move the task to Done from chat, like
  "mark 1 as done" already did. "what's the status", "where are we", "what's left" and "how is
  it going" answer with the status instead of waking the agent.
- Talking to the bot returns the model's own reply again, with the queue and the recent conversation in front of it, so it can say what is done, what is waiting, and what is piling up.
- Naming a queue in chat works again. "Add tasks to approved:" puts every numbered item in that section, and the same phrasing works for backlog, in progress, and done. The "On it" note no longer cuts the list off after the first item.
- A task with blank lines stays one backlog entry. The next queue edit no longer drops every paragraph after the first blank line. "add this to approved …" approves the task, and a wrapping quote is not part of the brief.
- Every task is stored as one title line and a brief, in every section. Adding, approving, starting, shipping, and sorting all write that shape, so a paste cannot land as a raw block and a later edit cannot drop the brief.

### Changed

- A conversation is the message, the recent chat, and the queue. The chat prompt no longer adds a rule list. A dirty work tree no longer stops `start`; set `ALLOW_DIRTY_TREE=false` to refuse that start.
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
