# Quickstart, in full

Fifteen minutes from nothing to a task running. The wizard does all of this; this
page is what it is doing, for when you want to see the pieces.

## 0. What you need

- Node 20 or newer (`node --version`)
- git, and a repo you want worked on
- an agent CLI: either Cline (`npm i -g cline`, or `brew install cline`) or Hermes (`hermes --version`; see hermes-agent.nousresearch.com/docs). The wizard asks which one to run, checks it, and offers to install it (and git) when missing.
- a Telegram account
- either an OpenRouter key or a machine that can run a local model

## 1. Get the code

```sh
git clone https://github.com/sahil311289/gatelane.git
cd gatelane
```

## 2. Run the wizard

```sh
make wizard
```

Ten questions, each checked before it is saved:

| Step | What it asks | How it is checked |
|---|---|---|
| 1 | node, git, and Hermes (default) or Cline on PATH | asks which agent CLI, then looks for it |
| 2 | bot token | `getMe`, and it shows the bot's username |
| 3 | your chat id | reads your next message from `getUpdates`, or you type it |
| 4 | the repo to work in | a local path only; must already be a git repo (Gatelane never clones the work repo, so no git auth is involved) |
| 5 | where the queue lives | its own repo (recommended, next to the work repo) or the work repo. A separate repo then asks whether commits stay on this machine or are pushed to origin |
| 6 | where tasks come from | file, GitHub issues, or Jira; credentials checked live |
| 7 | the models | DeepSeek by default. The key step names the routing: cost tier Medium, cheapest provider, service tier default, allowed tiers default flex priority, and an optional USD budget |
| 8 | the rules | concurrency, auto-start, auto-update cadence, merge gate, commits |
| 9 | behaviour | timeout, notifications, log level |
| 10 | summary | type `write`; then it offers to build a local CodeGraph index for the work repos, runs `doctor`, and offers to start |

It writes `.env` (mode `0600`), creates `QUEUE.md` in your queue repo if there is
no queue yet, and never overwrites a file it did not make.

## 3. Try it

In Telegram, message your bot:

```
help            → the command list (or tap / in the chat)
approved short  → one line per approved task
approved long   → the full task text
add try this    → appends to the backlog
approve 1       → approves it
start next      → the agent runs it on a new branch
ship it         → merges it and marks it Done
```

A first task that proves the loop end to end: `add+approve add a line to
README.md saying hello and run the gate`. Small, safe, and it exercises the branch,
the gate, the commit and the merge.

## 4. Keep it running

Saying yes at the end of `make wizard` installs the bridge as a user service and returns the shell. It starts again at login. A dropped network, hub, or session waits and reconnects on its own. `make dev` stays in the foreground, which is useful the first day. The service files are in `docs/ops.md`. Restarting is always safe.

## 5. Rather not run it yourself

Gatelane is owned by Zelo LLC. Everything above is free and stays free. If you
would rather someone else kept it healthy - bot, updates, gates, the 11pm wedge -
there is a managed option:
[$200 per bridge per month](https://buy.stripe.com/dRm4gB63gebJaMrb436sw02), or
[$600 once per bridge](https://buy.stripe.com/aFacN79fsaZx9In8VV6sw03) if you want
setup and will run it yourself.
[Book a 20-minute call](https://calendar.app.google/6YbMgQQ2rw7WRaS39), email [support@zelo.chat](mailto:support@zelo.chat), or read [gatelane.net](https://gatelane.net) first.

## 6. Make it yours

- `make wizard` again for any value; every answer comes back filled in. If this checkout already has a bridge, it asks whether to change it or add another. Another bridge is [$50 a month](https://buy.stripe.com/6oU00lbnA0kTaMr7RR6sw04) ([gatelane.net](https://gatelane.net)).
- `rules` in the chat prints the live configuration.
- `.clinerules` in your repo is part of every prompt; copy
  `examples/.clinerules` to start. For instructions shared by every task in a
  queue, edit the harness2-style `.gatelane/harness/` directory that
  `make wizard` creates in the queue repo (see `docs/workflow.md`).
- The task brief is the biggest lever on quality. Say where the code is, what
  "done" means, and which gate proves it.

## The four files that matter

| File | Why |
|---|---|
| `.env` | every setting, written by the wizard |
| `QUEUE.md` (in your queue repo) | what gets built, and in what order |
| `.clinerules` (in your work repo) | the rules every task is given |
| `logs/` | what happened, when the chat is not enough |
