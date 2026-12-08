# Changelog

Newest first. Dates are the day the change landed on `main`.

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
