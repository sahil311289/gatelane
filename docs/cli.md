# Terminal and CI mode

Gatelane is not only a Telegram bot. The bridge engine has a headless CLI that
uses the same `.env`, queue file, rules and gate command.

```sh
# after make wizard (or with --repo/--queue/--file/--gate flags)
node bridge/src/cli.mjs status
node bridge/src/cli.mjs usage
node bridge/src/cli.mjs approved long
node bridge/src/cli.mjs run next
node bridge/src/cli.mjs run 2
node bridge/src/cli.mjs run "fix the empty login email"
node bridge/src/cli.mjs proof
node bridge/src/cli.mjs ship
node bridge/src/cli.mjs rules
```

Or through Make:

```sh
make cli ARGS='run next'
make cli ARGS='proof'
```

## Flags

| Flag | Effect |
|---|---|
| `--env PATH` | load a specific `.env` (default `GATELANE_ENV` or `./.env`) |
| `--repo PATH` | set `AGENT_REPO` (relative paths resolve from the current directory) |
| `--queue PATH` | set `QUEUE_REPO` |
| `--file NAME` | set `QUEUE_FILE` |
| `--gate COMMAND` | set `GATE_COMMAND` |
| `--base BRANCH` | set `GIT_BASE_BRANCH` |
| `--model MODEL` | set the coding model (`CLINE_MODEL` / `OPENROUTER_CODING_MODEL`) |
| `--no-pr` | force a local merge even when `PR_MODE=true` |
| `--no-sync` | skip fetching the work repos before a run |

Environment variables for any key in `.env.example` are read too, so a CI secret
such as `OPENROUTER_API_KEY` does not need to live in a file.

## Daily usage footer

Every command's output ends with today's token and cost total kept in
`.gatelane/cost.json` beside the queue, for example:

```
today usage: 1,500 in / 250 out · $0.0035
```

`usage` and `status` print the fuller line instead (calls, tasks, session
context) and do not repeat the footer. The footer is read from a local file, so
showing it makes no model or API call and resets at midnight.

## Exit codes

- `0`: command completed and, for `run`/`ship`, the gate passed.
- `1`: bad arguments, a failed gate or agent run, or a refused ship.

This makes the CLI safe as a CI step:

```yaml
name: gatelane-task
on: workflow_dispatch
jobs:
  task:
    runs-on: [self-hosted, gatelane]
    steps:
      - uses: actions/checkout@v4
      - name: Run the next approved task
        run: node /opt/gatelane/bridge/src/cli.mjs run next --repo "$GITHUB_WORKSPACE"
        env:
          OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}
```

## Direct task text

`gatelane run "fix the login"` adds the task to the top of the queue file and
runs it immediately. With `TASK_SOURCE=github` or `jira`, add the task in that
tracker first and use `gatelane run next` (the tracker owns the queue order).
