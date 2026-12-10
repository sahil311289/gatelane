# Integrations: Jira, GitHub, or the file

Gatelane keeps one idea of a task: a title, a body, a status, and a URL. The queue
file is the default source and needs no account. GitHub and Jira are adapters
behind the same three calls, so the rest of the bridge does not care which one is
in use:

| Call | Meaning |
|---|---|
| `list({status:'approved'})` | the tasks that are approved and waiting |
| `claim(task)` | this one is starting: move it to in-progress |
| `complete(task, {summary, branch, gates})` | this one is done: comment, then move to done |

Set `TASK_SOURCE=file|github|jira` in `.env`. The wizard asks for it, checks the
credentials live, and writes every value.

## GitHub issues (and Projects v2)

**What it reads.** Open issues carrying `GITHUB_LABEL_APPROVED`
(default `gatelane:approved`), newest first, 50 at a time.

**What it writes.** On `claim`: removes the approved label, adds
`gatelane:in-progress`. On `complete`: posts one comment with the branch and the
gate result, then swaps to `gatelane:done`. If `GITHUB_PROJECT_NUMBER` is set, the
same two steps also move the card on that Projects v2 board, into the column
named by `GITHUB_PROJECT_IN_PROGRESS` / `GITHUB_PROJECT_DONE`.

**Token.** A fine-grained personal access token on that repository with
`Issues: read and write` and, if you use a board, `Projects: read and write`.
Classic tokens need `repo` and `project`. The wizard checks the token by reading
`/repos/{owner}/{repo}` and prints the repo name it sees.

**Board columns are matched by name**, not by id, so renaming a column in the UI
means changing the env value, not the code. If the column is missing, `claim`
fails loudly with the column name it wanted.

```sh
TASK_SOURCE=github
GITHUB_TOKEN=github_pat_xxx
GITHUB_REPO=your-name/your-repo
GITHUB_LABEL_APPROVED=gatelane:approved
GITHUB_LABEL_IN_PROGRESS=gatelane:in-progress
GITHUB_LABEL_DONE=gatelane:done
GITHUB_PROJECT_NUMBER=7            # optional
GITHUB_PROJECT_STATUS_FIELD=Status # optional
GITHUB_PROJECT_IN_PROGRESS=In Progress
GITHUB_PROJECT_DONE=Done
```

## Jira Cloud

**What it reads.** One JQL search, `JIRA_JQL`, default
`assignee = currentUser() AND status = "Approved" ORDER BY created ASC`. Only the
summary, description and status are fetched.

**What it writes.** On `claim`: the transition whose destination status is
`JIRA_STATUS_IN_PROGRESS`. On `complete`: a comment with the branch and gate
result, then the transition to `JIRA_STATUS_DONE`. Transitions are matched by
destination status name, because transition ids differ per workflow.

**Credentials.** Your email plus an API token from
`id.atlassian.com → Security → API tokens`, sent as HTTP Basic. The wizard checks
them against `/rest/api/3/myself` and prints the account name.

```sh
TASK_SOURCE=jira
JIRA_BASE_URL=https://your-site.atlassian.net
JIRA_EMAIL=you@example.com
JIRA_API_TOKEN=xxx
JIRA_JQL=project = ABC AND status = "Approved" ORDER BY created ASC
JIRA_STATUS_IN_PROGRESS=In Progress
JIRA_STATUS_DONE=Done
```

## The same commands, on the tracker

With `TASK_SOURCE=github` or `jira`, every queue command has a tracker form:

| Command | GitHub | Jira |
|---|---|---|
| `start next` / `start N` | the approved issue (by label), claimed to in-progress, commented and moved to done | the approved issue (by JQL), transitioned to in-progress, commented, transitioned to done |
| `approve 1,4` | backlog = open issues **without** the approved label; approving adds `gatelane:approved` | backlog = `JIRA_JQL_BACKLOG` (default: status "Backlog"); approving transitions to `JIRA_STATUS_APPROVED` |
| `done 1` | the approved issue is commented and moved to done, without a run | the approved issue is commented and transitioned to `JIRA_STATUS_DONE`, without a run |
| `add <text>` | creates an issue, labelled approved when you say `add+approve` or `add to approved`. A numbered list creates one issue per item. In progress and done are not created from chat | creates an issue in `JIRA_PROJECT_KEY`, transitioned when you say `add+approve` or `add to approved`. A numbered list creates one issue per item |
| `status` | `tasks from: github`, how many are approved, the first three titles | same, for Jira |
| `sort now` | ranks the approved list and records today's order in `.gatelane/order.json`; `start next` follows it | same |

**Why a recorded order instead of reordering the board.** GitHub has no issue order
to write to, and Jira's priority field is too coarse to rank twenty tasks. So the
sort answers the only question that matters the next morning - which one runs first -
in one small file, and leaves your board's manual order alone. Delete the file and
the provider order is back.

## When a provider refuses

A refused write stops the task at that step and says why in the chat with the
provider's own message. The work already done in the repo is kept, the branch is
still there, and nothing is marked done that the provider did not accept.

The adapters are deliberately small: one file per provider under
`bridge/src/sources/`, each tested against a fake HTTP server, including the
failures (`401 Bad credentials`, a missing project column, a workflow with no
transition to the status you named, a Jira description that is an Atlassian
document rather than prose).

## Adding another tracker

Copy `bridge/src/sources/github.mjs`, implement `list`, `claim` and `complete`,
register it in `bridge/src/sources/index.mjs`, and add the env keys. The bridge
only ever calls those three methods.
