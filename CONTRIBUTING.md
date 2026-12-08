# Contributing

Small, dependency-free, tested. That is the whole style guide.

```sh
make lint     # parse every file
make test     # the suite, ~2 seconds, no network
make smoke    # the whole loop end to end, with fakes
```

All three must pass before a pull request. CI runs them on Node 20, 22 and 24.

## Licence of your contribution

By opening a pull request you license your contribution under MIT, and you agree
the maintainer may relicense it as part of this project later (see `LICENSING.md`).
Say so in the pull request if you would rather not; we simply will not merge it.

## Where things live

| Path | What belongs there |
|---|---|
| `bridge/src/*.mjs` | one concern per file: telegram, queue, runs, rules, sort, git, llm, secrets, runlog |
| `bridge/src/sources/` | one file per task provider; implement `list`, `listBacklog`, `create`, `approve`, `claim`, `complete` |
| `bridge/test/*.test.mjs` | `node:test`, no network, fakes for HTTP and processes |
| `scripts/` | wizard, doctor, smoke: things a person runs |
| `docs/` | one page per question a user asks |

## Adding a task source

1. Copy `bridge/src/sources/github.mjs` and implement the six methods against the
   provider's API. Match errors through `errorText()` so failures read the same.
2. Register it in `bridge/src/sources/index.mjs` and add its env keys to
   `bridge/src/env.mjs`.
3. Add it to the wizard's source question, and to `scripts/doctor.mjs`.
4. Test it against a fake HTTP responder, including a 401 and one refusal from the
   provider (`bridge/test/sources_github.test.mjs` is the pattern).
5. Document it in `docs/integrations.md` with the permissions it needs.

## Rules that keep this honest

- No dependencies. If it cannot be done with Node's standard library, say why in
  the pull request before adding anything.
- Every claim in the docs must be true of the code. If you change behaviour, change
  the sentence that describes it in the same commit.
- A feature without a test is not finished; a test that cannot fail is not a test.
- Never commit a secret, never widen the chat allowlist, never make merging
  automatic by default.
