# Cost model

What a task costs, and where the money actually goes.

## The shape of a task

A task is a conversation: the agent reads files, edits, runs the gate, maybe repeats.
Cost scales with **tokens read**, not with how long you waited.

| Part | Rough tokens | Note |
|---|---|---|
| system prompt + `.clinerules` | 1–3k per turn | paid on every turn; keep the rules short |
| the task brief | 200–2k | one entry from the queue |
| files it reads | 2–50k | the big variable: whole files, not snippets |
| its own edits | 1–10k | written back out |
| gate output it reads | 0.5–5k | a full suite log is expensive |

## The rates, checked 2026-12-14

From `openrouter.ai/models`:

| Model | Input | Output |
|---|---|---|
| deepseek/deepseek-v4.1-flash-1214 (#1 on 2026-12-28) | $0.08/M | $0.10/M |
| deepseek/deepseek-v4.1-flash-1017 | $0.036/M | $0.50/M |
| qwen/qwen3-coder | $0.30/M | $1.00/M |
| openai/gpt-5 | $1.25/M | $10.00/M |
| anthropic/claude-sonnet-4.5 | $3.00/M | $15.00/M |

## Worked examples

Input dominates: the agent re-sends the conversation every turn, so a 20-turn task
with a 30k-token context has already read about 600k tokens even if it never opened
another file.

| Task | In | Out | DeepSeek | GPT-5 | Sonnet 4.5 |
|---|---|---|---|---|---|
| one file, one gate run | 150k | 8k | $0.005 | $0.27 | $0.57 |
| a normal task, 20 turns | 600k | 20k | $0.016 | $0.95 | $2.10 |
| 60 turns and a big log | 2M | 60k | $0.052 | $3.10 | $6.90 |

Ten normal tasks a day on the default is about **16 cents**; the same ten on Sonnet is
about **$21**. That gap, not the ranking, is why DeepSeek is the default for both
roles until a task proves it needs more.

The gate is the hidden cost multiplier:

| Behaviour | Cost |
|---|---|
| run the suite once at the end | baseline |
| run it after every edit | 3–10× |

On the default those multipliers are fractions of a cent, which is why it is cheap to
be generous with context there and expensive to be sloppy on a frontier model.
| read a 2,000-line failure log | adds a lot, and rarely helps |

So say the narrowest gate in the task when you can: "gate: `go test ./pkg/server`".

## Cheaper without being worse

1. **Two models.** Sorting on a cheap model, coding on whatever the task needs.
2. **A local model for routine work.** `MODEL_ORDER=local,openrouter` takes the
   rename-and-test jobs off the bill.
## Two daily limits, and where the number comes from

The spend is the figure your provider reports for the key — OpenRouter returns it for the account — so it matches the invoice rather than an estimate. A local model reports nothing and costs nothing.

`DAILY_SOFT_USD` is the polite one: at that point the chat asks you to slow down for the rest of the day, and tasks still run. At 90% of `DAILY_HARD_USD` the chat says to rest after the task that is running. At the hard limit nothing new starts, the queue is left exactly as it was, and the work picks up at 00:00 the next day. `make wizard` asks for both; 0 turns either one off.

A provider that is rate limited or down is skipped while it cools down and the next provider in `MODEL_ORDER` answers, so a busy provider costs you a few seconds instead of a task. The cooldowns live in `.gatelane/providers.json` in the queue repo.

3. **Tight briefs.** A task that names the file and the test costs a third of "make
   the reports better".
4. **One task per branch.** Rework from a clean branch is cheaper than one giant
   task that has to re-read everything.
5. **Tasks start when you message.** A run never spends while you are away.

## What it never does

- No retry storm: a timeout kills the run instead of letting it loop.
- No background polling of a model. The only waiting is Telegram's long poll, which
  is free.
- No telemetry of ours to pay for.

## Tracking it yourself

Each provider has usage pages (OpenRouter: *Activity*; Ollama: local, free). The
bridge tells you the branch, the gate result, the token totals and the agent's
exit code per task, so you can line up spend with outcomes and drop the tasks that
cost more than they return. `usage` in the chat shows the model, reasoning effort,
the current context size, session token totals (including reasoning tokens), today's
CLI task totals, and daily spend.

## What keeps context from growing forever

- **Session rotation**: `SESSION_MAX_TURNS` (25) and `SESSION_MAX_INPUT_TOKENS`
  (100000) both start a fresh Cline session with a short handoff. A single request
  that crosses the token cap mid-turn is aborted and continued in a fresh session
  (up to 3 times per message); after that the session that is running is allowed
  to finish the turn, with Cline's own compaction trimming the context, instead of
  failing the message. `/compact` rotates on the next message and keeps a recap of
  the last exchanges.
- **Compaction**: chat sessions and the `cline` CLI use deterministic `basic`
  compaction (`CHAT_COMPACTION_STRATEGY`, `CLINE_COMPACTION`), which costs no extra
  model call. `agentic` asks a model to summarise and costs tokens.
- **Output cap**: `CHAT_MAX_OUTPUT_TOKENS` (16000) caps each chat model call,
  including reasoning tokens; `CLI_MAX_OUTPUT_TOKENS` (16000) applies the same cap
  to Cline CLI task/chat calls by writing `maxTokens` into the provider settings
  file on bridge start (the CLI has no `--max-tokens` flag). `0` restores the model
  default.
- **Local voice notes**: Telegram voice notes are transcribed on this machine with
  `whisper.cpp` and a ggml model cached from the free `gatelane-models` GitHub repo,
  so voice commands add no transcription API cost. The first use downloads the model
  once and needs `ffmpeg` to turn Ogg/Opus into WAV.
- **Reasoning**: coding/chat runs at `REASONING_EFFORT` (default `high`); sorting
  and task titles run on the same model with reasoning off and a small budget.
- **Small tool schema**: `CHAT_ENABLE_SPAWN` and `CHAT_ENABLE_TEAMS` default off, so
  subagent/team tool definitions are not sent on every chat call.
- **Cheap handoff**: rotation/compact handoffs use the reasoning-off sort model for
  a short summary when available, instead of replaying the transcript.
- **Resume cooldown**: the same unfinished work is not auto-resumed again for
  `RESUME_COOLDOWN_MINUTES` (180), so a stale In Progress task does not burn tokens
  on every restart.
- **Token savings** (`TOKEN_SAVINGS=off` turns them off), after MiniMax Code's
  harness: a long `.clinerules` is sent as the lead of each rule instead of the
  whole file; finished work is recorded in a small ledger beside the queue
  (`.gatelane/ledger.json`) and injected as "Working state" so the next run does
  not have to ask again; a rotation handoff is compacted to the last exchange;
  and the agent is told about `bridge/src/toolrun.mjs`, which runs a small
  sandboxed script to batch reads, greps and listings and return only the short
  result. `node bridge/src/efficiency-bench.mjs --repo <path>` measures the same
  workloads with and without the savings; it prints token estimates, not a
  provider bill.
