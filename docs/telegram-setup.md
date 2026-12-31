# Telegram setup, the parts that matter

You need one bot and one chat id. Five minutes.

## 1. Make the bot

1. Open [@BotFather](https://t.me/BotFather) in Telegram, send `/newbot`.
2. Pick a name ("Gatelane") and a username ending in `bot` (`my_gatelane_bot`).
3. It replies with a token that looks like `8123456789:AAH...`. That is
   `TELEGRAM_BOT_TOKEN`. Treat it like a password: anyone holding it can read the
   bot's messages and send as it.

The wizard checks the token with `getMe` before saving it, so a typo fails at once
and you see the bot's username.

## 2. Keep it off the public listing

BotFather → `/setjoingroups` → **Disable** (unless you want it in a group), and
`/setprivacy` → **Enable**. A bot that only answers you does not need either, but
disabling them means a stranger cannot add your bot to a group and read what the
agent says.

## 3. Your chat id

The bridge answers exactly one chat id and ignores everything else, so a leaked
token cannot spend your money on someone else's tasks.

Easiest: run `make wizard`, choose "Read it from your next message", and send the
bot anything. It fills the id in.

By hand: send the bot a message, then

```sh
TOKEN=... # your token
curl -s "https://api.telegram.org/bot$TOKEN/getUpdates" | grep -o '"chat":{"id":[-0-9]*'
```

The number is `TELEGRAM_CHAT_ID`. Private chats are positive; group chats are
negative (`-100…` is normal for supergroups).

## 4. Something that can block you

- **A webhook is set.** `getUpdates` returns `409 Conflict` when a webhook is
  registered. Clear it: `curl "https://api.telegram.org/bot$TOKEN/deleteWebhook"`.
- **Two bridges at once.** Both poll, both see half the messages. Run one.
- **Bot can't message first.** You must send it a message before it can reply.
- **Rate limits.** Telegram allows about 30 messages a second to one chat; the
  bridge sends a handful per task, so this only matters if you script it.

## 5. The command menu

When the bridge starts it registers the command list with Telegram. In the chat, tap `/` and the menu lists them, with a short description of each. `/help` and `help` print the same list. `/start` on its own does too, because that is what Telegram sends when the chat is opened. Running a task is still `start next` or `start 2` (a slash in front is fine: `/start next`).

## 6. What the chat looks like

```
you: help
gatelane: Gatelane commands
        start N        run approved task N (or "start next")
        …

you: start next
gatelane: On it: start next
gatelane: Finished: **Add CSV export to reports.**
        Branch `agent/add-csv-export-to-reports`.
        Pushed `agent/add-csv-export-to-reports`.
        Gate passed.
        Reply "ship it" to merge, or "rework <note>" to try again.

        approved 0 · in progress 1 · done 0 · backlog 0
```

Photos, videos and media the agent produces in `EVIDENCE_DIR` (the queue repo's
`.evidence/` folder, one subfolder per git branch) are posted back with `sendPhoto` /
`sendDocument` as soon as the run reaches them, so a UI change can be seen from your
phone without opening a folder on the laptop. Nothing is kept in `/tmp`. Files (`diff`, logs) arrive with
`sendDocument`.

## 7. What makes the chat feel quick

- A message gets a 👀 reaction and a typing indicator immediately, and the reply grows in one
  bubble (Markdown is rendered as Telegram HTML, with code blocks preserved across long answers).
  For chat the dim status line shows a short readable activity (`Step 2: reading bridge/src/runs.mjs · 14s`)
  or the current reasoning snippet instead of a bare "Thinking…"; a task run gets its own small
  `Working on: <task> · 2m 10s` bubble with the current tool step, edited in place every few
  seconds. The bubble id, task title, step number and start time are kept in `.gatelane/state.json`,
  so after a bridge restart the resumed turn keeps editing the same bubble with the elapsed time
  and step count continuing instead of starting over. Neither bubble ever shows raw JSON or full tool output.
- A long answer is split without breaking a code fence. If Telegram rejects the markup, that
  chunk is sent as plain text instead of vanishing.
- A failed send (a Telegram 5xx or a dropped connection) is retried and, if it still fails,
  kept in `.gatelane/state.json` and delivered when the bot reconnects.
- A photo sent to the bot is downloaded and attached to the turn; a document is saved under
  `.gatelane/inbox/` and its path is given to the agent. A voice note is saved there and
  transcribed locally with `whisper.cpp` (a one-time model download from a free GitHub repo),
  then sent as your message or command — say "status", "approved tasks", "start next",
  "delete task 3" or "show the backlog" by voice and it works like typing it, answered
  locally without a model. `delete 3` (or `delete task 3 from backlog`) removes numbered
  tasks from a queue section without starting an agent run. If transcription fails, the
  saved file and reason are passed to the agent.
- Answers can also be listened to: `voice on` makes the bot send each model answer as a
  Telegram voice note beside the text, spoken on this machine with the system's text-to-speech
  (`say` on macOS, `espeak-ng` on Linux) and converted by `ffmpeg` — no paid speech service.
  `voice off` stops it, `voice` shows whether it is on, and `voice test` sends a sample now.
  Because local speech is free, every answer carries the choice right under the message when
  voice replies are off (`Voice reply` for that message, `Voice on (text + voice)` for all
  answers) and a `Text only` button when they are on, so both options are always one tap away.
- One-tap buttons follow the actions: after a task finishes, tap `Ship it`, `Diff`, a rework
  preset (`Rework tests`, `Rework review`, `Rework simplify`) or `Status` instead of typing
  the words; `stop` stays reachable while a task runs. The `approved` list shows `Start 1/2/3`
  shortcuts, and `status`/`usage` carry `Approved`, `Usage` and `Stop` buttons.
- `new` starts a fresh Cline session (or `/new`); `compact` does the same on the next message
  but carries a short recap of the last exchanges; `usage` shows the model, reasoning effort,
  session turns, current context tokens, session totals and today's spend.
  `SESSION_MAX_TURNS` and `SESSION_MAX_INPUT_TOKENS` rotate automatically (with a recap) so the
  whole transcript is not re-sent forever, which is what makes long chats slow and expensive.
  Chat sessions use Cline's deterministic `basic` compaction and a per-call output cap.
- Inline buttons and `stop` work mid-run; a message sent while a task is running is queued and
  handed to the model when the task finishes, not silently dropped.
- Telegram 409 Conflict means another process is polling the same bot token; the bridge now
  takes a pid lock per bot token so a second process refuses to start instead of splitting updates.
- `retry` (or the `Retry` button on an error) runs the last request that failed again. On restart,
  the same unfinished work is not auto-resumed again for `RESUME_COOLDOWN_MINUTES` (default 180).
- A task's detailed reply replaces its progress bubble when Telegram can edit it. The progress
  bubble names the current tool/step and the latest activity text. Evidence media includes
  videos (`sendVideo`) and multiple photos are grouped into an album; voice notes are
  transcribed locally for the agent (or saved with the reason if transcription fails).
