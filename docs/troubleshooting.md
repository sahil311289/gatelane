# When it does not work

Start with `make doctor`. It checks the token, the chat id, the repos, the queue
file and the model, and prints the fix for each failure. The table below is for
everything else.

## The bot is silent

| Check | Fix |
|---|---|
| `make doctor` says `.env` missing | `make wizard` |
| `409 Conflict` in the log | a webhook is set: `curl "https://api.telegram.org/bot$TOKEN/deleteWebhook"` |
| messages arrive twice | two bridges are polling. Stop the extra one with the command the wizard printed (`launchctl bootout …` on macOS). A crash comes back; `bootout` leaves it down |
| nothing at all in the log | the process is not running: `make dev` |
| you messaged a group | the bridge only answers `TELEGRAM_CHAT_ID`; check the id is yours |
| it answers twice after a restart | should not happen since `.gatelane/state.json`; delete that file to reset the offset |
| a reply never arrives | Telegram rate limit: the bridge waits `retry_after` and retries once, then reports it in the log |
| it went quiet after sleep or a laptop restart | it reconnects on its own: Telegram first, then the Cline hub. `status` is the check that it is back. The log line is `hub dropped` or `telegram reconnected` |

## `start` does nothing useful

| Reply | Meaning |
|---|---|
| `nothing approved yet; reply "approve N" first` | the approved list is empty |
| `Not starting: one task at a time…` | a task is open; `stop`, or finish it, or raise `MAX_CONCURRENT_TASKS` |
| `queue is missing: …` | the file has lost one of its four `###` headings |
| `Could not create agent/…` | the repo is dirty on another branch, or the base branch is missing |

## The agent runs but the task is bad

- **It edited the wrong file.** The task brief is too vague; name the file and the
  expected behaviour. Then `rework <that>`.
- **It gave up twice.** Common with a local 7B on a big file. Switch
  `OPENROUTER_CODING_MODEL` to something stronger for that task.
- **It kept re-running the whole test suite.** Say in the task which command to run,
  e.g. "gate: `go test ./pkg/server`".
- **It wants to install packages.** It probably should not. Add that to
  `.clinerules` and to the task.

## The gate fails

That is the gate doing its job. The reply says the gate failed and keeps the
branch, so nothing is lost. `logs` has the agent output:

```sh
git -C /path/to/repo switch agent/your-task
npm test              # or your GATE_COMMAND
```

Fix it yourself and `ship it`, or ask for `rework <what to change>`.

## `ship it` fails

- **`Merge failed: …`** — usually a dirty working tree or a conflict on the base
  branch. Resolve it in the repo, then run `ship it` again.
- **`Nothing is in progress to ship.`** — the queue's In Progress section is empty;
  the task already moved or never started.

## Model errors

| Error text | Cause |
|---|---|
| `401 No auth credentials found` | `OPENROUTER_API_KEY` is wrong or unset |
| `404 model not found` | the model id changed; pick another from `openrouter.ai/models` |
| `local model call failed: ECONNREFUSED` | nothing is listening: `make local` |
| `server lists N model(s), none named X` | the local model is not pulled: `docker exec -it gatelane-ollama ollama pull X` |

The reply from `runStart` includes both providers' errors when neither answers, so
you can see which one is broken.

## The queue

| Reply | Fix |
|---|---|
| `Queue committed on this machine.` | `QUEUE_PUSH=false`. Re-run `make wizard`, step 5, and choose origin to push |
| `queue repo has no origin remote` | push is on, and the queue folder has no origin. Re-run `make wizard`, step 5. Choosing origin creates a private GitHub repo. Choosing this machine sets `QUEUE_PUSH=false` |

## GitHub or Jira

| Symptom | Fix |
|---|---|
| `401 Bad credentials` | token wrong, or missing `issues: write` on that repo |
| `403 Resource not accessible by personal access token` | fine-grained token lacks `Projects: read and write` |
| `that issue is not on the configured board` | `GITHUB_PROJECT_NUMBER` points at a different board |
| `no "In Progress" column on "Status"` | the column is named differently; set `GITHUB_PROJECT_IN_PROGRESS` |
| `no transition to "In Progress" (available: To Do, …)` | your Jira workflow uses other names; set `JIRA_STATUS_IN_PROGRESS` |
| Jira comment looks empty | the description was an Atlassian document with no text runs; harmless |

## Tests and the repo itself

```sh
make test               # the bridge's own suite, ~2 seconds, no network
node --check bridge/src/bridge.mjs
```

If `make test` fails after you edited the bridge, the failure names the module:
`handlers`, `queue_ops`, `rules`, `sort`, `sources_*`, `repo`, `probe`, `env`,
`cline`, `detect`.

## Still stuck?

Open an issue with: the reply the bot gave, the last 40 lines of the log, `make
doctor` output with the token line masked, and your `.env` keys without the values.
That is enough to reproduce almost anything.
