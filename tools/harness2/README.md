# Harness tuning sidecar (harness2)

`make tune` runs [harness2](https://github.com/google-research/harness2)'s
Propose-Probe-Compose loop against tasks from this queue repo and adopts a
refined `.gatelane/harness/` only when the work repo's gate passes.

## Usage

```sh
make tune                          # first Done task in QUEUE.md, k=1, parallel
make tune ARGS='--task "Fix the flaky test" --no-apply'
make tune ARGS='--max-tasks 3 --k 2 --mode sequential'
make tune ARGS='--scripted --no-apply'   # offline smoke with a deterministic proposer
make tune ARGS='--help'
```

Options: `--task` (repeatable), `--section approved|in-progress|done|backlog`,
`--max-tasks N`, `--k N`, `--mode parallel|sequential`, `--repo`, `--queue-repo`,
`--queue-file`, `--gate`, `--base`, `--runs-dir`, `--no-apply`, `--scripted`,
`--timeout-min N`.

The first run bootstraps `tools/harness2/.venv` with `uv` and installs harness2
pinned to one commit. Set `GATELANE_TUNE_PYTHON` to use an existing Python that
already has harness2 installed (for example a development checkout).

## What one run does

1. Picks task briefs (explicit `--task`, or the first entry of a queue section).
2. For each task, runs the base rollout, proposes `inv`/`dom` candidate harnesses
   from the trajectory evidence, probes them, composes a final harness, and
   reflects on the adopted one (harness2's method). At `k=1` this is four agent
   rollouts and three proposer sessions.
3. Every rollout runs in an isolated clone of the work repo under
   `.gatelane/tune/_executions/<run_id>/workspace`, with the candidate tree in
   `.gatelane/harness/`. The configured agent CLI (`AGENT_CLI`, Cline or Hermes)
   receives the normal Gatelane task prompt; the gate command runs in the clone.
4. A refined harness is adopted only if its final rollout's gate passed, the
   tree validates, and it differs from the base. The previous harness is backed
   up under `.gatelane/tune/backups/`, and the adopted files are written to the
   queue repo's `.gatelane/harness/` (review with `git diff` there).
5. `plugin/` components are rejected because Cline and Hermes cannot run them.

Runs, evidence and the library stay in `.gatelane/tune/` beside the queue; add
that folder to the queue repo's `.gitignore` if you do not want its logs
committed. Use a fresh `--runs-dir` when you want a clean run (a repeated
`--runs-dir` resumes the saved task summaries).

Automatic cadence: the bridge itself runs a cheap one-call reflection after every
finished task (`AUTO_REFLECT`, on by default) that appends at most one bounded
rule to `guardrails.md`, `LongTermMEMORY.md` or
`tool_descriptions/tool_guidance.md`. After a failed gate or a rework it also
starts this sidecar in the background at most once per `AUTO_TUNE_HOURS`
(default 168, weekly) with the finished task as `--task`; `AUTO_TUNE=off` or
`AUTO_TUNE_HOURS=0` disables that. The full loop still runs on demand through
`make tune`.

## Tests

```sh
# with a Python that has harness2 installed:
python -m unittest discover -s tools/harness2/tests -v
```
