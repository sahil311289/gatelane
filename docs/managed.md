# Managed Gatelane

Gatelane is owned by Zelo LLC. The repo is MIT and free. Running it well is a
job, though: a bot per customer, secrets, updates, a gate that stays green, and
someone to call when a task wedges at 11pm. That is what the managed option is for.

**Short version:** you keep your repo, your model provider and your keys. Zelo LLC
runs the bridge, keeps it updated, and answers.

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

A bridge is one bot, one repo, and one queue. A second repo that needs its own bot
is another bridge. The quantity on either link is the number of bridges.

| Shape | What you pay | What you get |
|---|---|---|
| Managed bridge | [$200 per bridge per month](https://buy.stripe.com/dRm4gB63gebJaMrb436sw02) | Zelo LLC runs it. Setup, updates, nightly doctor, and an answer when a task wedges are included. Billed monthly until you cancel. |
| Setup only | [$600 once per bridge](https://buy.stripe.com/aFacN79fsaZx9In8VV6sw03) | Zelo LLC installs it, wires your tracker, writes your rules, and hands over a runbook. You keep running it. |

Take one or the other. A managed bridge already includes setup. Your model account
stays yours, and there is no markup on tokens.

## A second bridge you run yourself

That is a different offer. The first bridge in this repo is free. Another one,
with its own bot, is [$50 per month](https://buy.stripe.com/6oU00lbnA0kTaMr7RR6sw04).
The quantity on that link is how many extra bridges. `make wizard` opens payment
before it writes one. You still run it. Stopping payment stops new bridges and
leaves the ones you have alone. See `docs/license.md`.

Honest note: this is a small, new product. A guaranteed response time, SSO, audit
retention, or a signed DPA is not on the link. Say so on the call and Zelo LLC
will say whether it can do it.

## How to start

Pay for the shape you want, then open an issue titled "managed" on
[this repository](https://github.com/sahil311289/gatelane/issues/new) with three
things: the repo, the command that proves a change is good (your gate), and where
your tasks live today (nothing, GitHub, Jira). The payment page collects an email
and nothing else, so the issue is how the work starts.

Not sure it fits? **Book a 20-minute call:**
[calendar.app.google/6YbMgQQ2rw7WRaS39](https://calendar.app.google/6YbMgQQ2rw7WRaS39).
Come with the same three things. You will leave knowing whether this fits. The
price is the table above.

## Common questions

**Can I try it first?** Yes - that is what the free repo is for. `make wizard`,
`make doctor`, `make dev`, run two tasks. Most people can tell from that whether
they want to run it themselves.

**Do you get access to my code?** Only the repository you point the bridge at, and
only as much as the agent needs to run a task. If you would rather Zelo LLC
never touch it, the self-hosted shape is for you.

**What happens to my data if I stop?** Nothing is deleted by stopping. Run logs and
state live in your queue repo's `.gatelane/` folder; delete it and they are gone.

**Which model?** Whatever you pick - DeepSeek via OpenRouter is the default
because it is cheap and good at this, and a local model works the same way.

## Intellectual property

Copyright in the Gatelane software is Zelo LLC's. The MIT license in `LICENSE`
is the grant, and the warranty disclaimer in that file is Zelo LLC's. The name
Gatelane is a trademark of Zelo LLC (`TRADEMARK.md`).

Your repository, your model account, and your git history stay yours. A managed
bridge does not assign them to Zelo LLC.

## Warranty

Zelo LLC provides the managed bridge and the setup engagement. Zelo LLC
disclaims implied warranties, including merchantability and fitness for a
particular purpose, and does not warrant uninterrupted or error-free operation.
The description on this page is the service. A guaranteed response time, SSO,
audit retention, or a signed DPA is included only when a statement of work from
Zelo LLC says so. Liability for a paid engagement sits with Zelo LLC, not with
an individual, and is limited to the fees paid to Zelo LLC for that bridge
during the three months before the claim.

## Payment

Pay Zelo LLC. The Stripe links on this page charge Zelo LLC, and Stripe pays
out to Zelo LLC's business bank account. Do not pay an individual. Invoices are
issued by Zelo LLC.

The client papers are `docs/terms.md`, `docs/privacy.md`, `docs/msa.md`,
`docs/sow.md`, and `docs/invoice.md`.
