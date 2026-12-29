# The stack: models, and what they cost

Two models are configured, both asked for by the wizard, both defaulting to
DeepSeek Flash through OpenRouter. The default is the current Flash release;
its predecessor was #1 by tokens processed on
[OpenRouter's rankings](https://openrouter.ai/rankings) for weeks before it.

Rates read from `openrouter.ai/models` on 2026-12-14, and the cost of a task that
reads 600k tokens and writes 20k:

| Model | Input | Output | Cost of a 600k-in / 20k-out task |
|---|---|---|---|
| **deepseek/deepseek-v4.1-flash-1214** (example #1 on 2026-12-28) | **$0.08/M** | **$0.10/M** | **$0.05** |
| deepseek/deepseek-v4.1-flash-1017 | $0.036/M | $0.50/M | $0.032 |
| qwen/qwen3-coder | $0.30/M | $1.00/M | $0.20 |
| openai/gpt-5 | $1.25/M | $10.00/M | $0.95 |
| anthropic/claude-sonnet-4.5 | $3.00/M | $15.00/M | $2.10 |

The default is therefore 4x cheaper than the next model on the shortlist and 42x
cheaper than the frontier pair, for a workload where most tokens are input the agent
read rather than output it wrote. 1214 trades input price for output price against
1017: cheaper on long writes, dearer on long reads. That is the whole argument for
using one Flash model for both roles until a task proves it needs more:

| Role | Env value | Default | What it does |
|---|---|---|---|
| Coding | `OPENROUTER_CODING_MODEL` | #1 on OpenRouter rankings (set at setup and daily) | the model `cline` runs the task with |
| Sorting | `OPENROUTER_SORT_MODEL` | same | the daily backlog ordering and short summaries |

## The daily best-model check

`bridge/src/model-sync.mjs` runs once a day after `MODEL_SYNC_TIME` (default
`03:00` local; `AUTO_MODEL_SYNC=false` turns it off). It reads OpenRouter's
public [rankings](https://openrouter.ai/rankings) page, takes the first entry of
the "Top LLMs by weekly token usage" leaderboard, confirms that model is still in
`openrouter.ai/api/v1/models`, and writes it into every bridge `.env` on the
machine (`OPENROUTER_CODING_MODEL`, `OPENROUTER_SORT_MODEL`, `OPENROUTER_MODEL`),
Cline's `providers.json` for the OpenRouter provider, and Hermes's
`model.default` with `hermes config set`. Each running bridge also switches its
in-process router (`llm.setModels`) and picks it up for tasks immediately; chat
sessions rotate on the next message because the session signature includes the
model. If the page cannot be read, the model is not offered, or the check is
already done for today, nothing changes; a failure retries after 30 minutes.
The last result is in the queue repo's `.gatelane/model-sync.json`. `best model`
in Telegram or `make model-sync` (also `scripts/model-sync.mjs --force`) runs
the same check now; the bridge itself is the scheduler, so no cron entry is
needed.

Any OpenRouter id works (`anthropic/claude-sonnet-4.5`, `openai/gpt-5`,
`google/gemini-2.5-pro`, `qwen/qwen3-coder`, …). The wizard lists a shortlist and
also accepts a typed id, warning if it is not in the live model list that day.

## Routing on the key

The wizard prints this when it asks for the key. Set it on the key at
[openrouter.ai/keys](https://openrouter.ai/keys), under Routing, before you paste:

| Setting | Value |
|---|---|
| Cost tier | Medium |
| Default provider sort | Price (cheapest) |
| Default service tier | default |
| Allowed service tiers | default, flex, priority |
| Default model | #1 on OpenRouter rankings by weekly tokens, read live at setup |

It then asks for an optional budget in USD. Blank means no cap. A number is the
most that key may spend. Set the same number as the key's credit limit.
OpenRouter is what stops the key; `OPENROUTER_KEY_LIMIT` is the number the
wizard and doctor check against that limit.

## Why two

Sorting is a small, high-volume job: it reads a list of titles and writes an order.
A cheap model does that well. Coding is where quality matters, so you may want a
stronger model there and a cheap one for sorting — that split is exactly why the
two values are separate.

## Fallback order

`MODEL_ORDER` says which provider is tried first: `openrouter`, `local`, or
`local,openrouter`. The first that answers wins, and if both fail the reply tells
you which error each one gave, so a bad key never looks like a bad prompt.

## What a task costs

Rough numbers, using the caps the code enforces (a 45-minute task, one repo):

| Provider | Model class | Typical task | Note |
|---|---|---|---|
| OpenRouter | DeepSeek flash | a few cents | most of our tasks: one file, one test run |
| OpenRouter | frontier (Claude/GPT class) | 10–30× that | worth it for a hard refactor, painful for a rename |
| Local | 7B coder | free after setup | slower; fine for small edits, weaker on long files |
| Local | 30B+ coder | free after setup | needs a real GPU; much closer to a frontier model |

Exact per-task cost depends on how much the agent reads. The lever that matters is
the gate command: a task that runs the whole suite ten times costs ten times more
than one that runs it once at the end. Say so in the task if it matters.

## Choosing a local model

`make local` starts Ollama and pulls `qwen2.5-coder:7b`. If the model you want is
larger than your memory, `docs/local-llm.md` shows the Magnitude setup, which
Gatelane treats as another OpenAI-compatible local server. Good defaults by hardware:

| Hardware | Model | Expectation |
|---|---|---|
| laptop, no GPU | `qwen2.5-coder:7b` | usable for small, well-scoped tasks |
| 16–24 GB GPU | `qwen2.5-coder:14b` or `32b` | most everyday tasks |
| 48 GB+ | `qwen2.5-coder:32b`, `devstral` | close enough to stop paying for routine work |

Details, including how to change the model the compose file pulls: `local-llm.md`.
