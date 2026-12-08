# Managed Gatelane

The repo is MIT and free. Running it well is a job, though: a bot per
customer, secrets, updates, a gate that stays green, and someone to call when a
task wedges at 11pm. That is what the managed option is for.

**Short version:** you keep your repo, your model provider and your keys. I run
the bridge, keep it updated, and answer.

## What managed looks like

| You get | Detail |
|---|---|
| A running bridge | One instance per customer, on its own bot and chat, updated when a release lands and CI passes |
| Setup done with you | Bot creation, your repo wired, `GATE_COMMAND` chosen, `.clinerules` written, first three tasks queued and run |
| Your task source wired | The queue file, GitHub issues, or Jira, with the labels/statuses your team actually uses |
| Monitoring | Nightly `make doctor`, run logs kept, someone told when a task fails its gate |
| Support | A real person for "it stopped", "the model picked a bad plan", "how do I make this task smaller" |

## What you keep

- **Your repository.** It never leaves your machine or your organisation.
- **Your model account.** OpenRouter or your own local model; you pay the provider
  directly, so there is no markup on tokens.
- **Your history.** Branches, gates and merges all happen in your git, under your
  approvals.
- **A way out.** The whole thing is this repo. If you stop paying, your setup keeps
  working: nothing is locked and there is no proprietary runtime.

## What it costs

Priced per seat, quoted after a short call, agreed before anything starts. There
are two shapes:

- **Managed** - monthly per seat, includes setup, updates, monitoring and support.
- **Self-hosted with setup** - a one-off engagement: I install it, wire your
  tracker, write your rules and hand over a runbook. You keep running it.

Honest note: this is a small, new product. If your repo has compliance
requirements I cannot meet yet (SSO, audit retention, a signed DPA from a company
that has one), say so on the call and I will tell you rather than pretend.

## How to start

**Book a 20-minute call:** [calendar.app.google/6YbMgQQ2rw7WRaS39](https://calendar.app.google/6YbMgQQ2rw7WRaS39)

Pick a slot and come with three things: the repo you want it to work in, the
command that proves a change is good (your gate), and where your tasks live today
(nothing, GitHub, Jira). You will leave the call knowing whether this fits and
what it costs; no pitch deck.

Prefer writing? Open an issue titled "managed" on
[this repository](https://github.com/sahil311289/gatelane/issues/new) with the same
three answers.

## Common questions

**Can I try it first?** Yes - that is what the free repo is for. `make wizard`,
`make doctor`, `make dev`, run two tasks. Most people can tell from that whether
they want to run it themselves.

**Do you get access to my code?** Only the repository you point the bridge at, and
only as much as the agent needs to run a task. If you would rather I never touch
it, the self-hosted shape is for you.

**What happens to my data if I stop?** Nothing is deleted by stopping. Run logs and
state live in your queue repo's `.gatelane/` folder; delete it and they are gone.

**Which model?** Whatever you pick - DeepSeek via OpenRouter is the default
because it is cheap and good at this, and a local model works the same way.
