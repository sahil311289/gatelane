# Security: what you are actually giving the bot

Read this before you point Gatelane at a repo you care about.

## The short version

- Cline runs **as you**, with your shell's permissions, in the repos you selected.
- The bot answers **one chat id** and ignores every other message.
- The token in `.env` is as sensitive as your SSH key. It is written `0600`.
- Nothing here is a sandbox. If you need one, run the whole thing in a container or
  a throwaway VM.

## What the agent can do

`cline --auto-approve true` lets the agent run tools without asking: read and write
files in the repo, run shell commands, run your tests. That is the point — it is
also why the repo matters.

Mitigations that actually help:

1. **Point it at the repos you mean.** A checkout, or a folder of checkouts you then pick from. Do not point it at `~`.
2. **Never `main`.** The pipeline creates `agent/<slug>` and commits there; the
   merge is a separate command you type.
3. **Give it a gate.** `GATE_COMMAND` is the only automated judgement of the work.
4. **Read the rules file.** `.clinerules` in the work repo is part of every prompt;
   put your conventions there (see `examples/.clinerules`).
5. **Use a dedicated user or container** if the repo has production credentials in
   `.env` files. The agent can read them, because you can.

## The Telegram side

- **Only `TELEGRAM_CHAT_ID` is obeyed.** A message from any other chat is logged and
  dropped before it is parsed.
- **The work repo is local only.** Gatelane never clones it and never asks for git
  credentials; it only runs git in a folder you already have, so the only
  credentials in play are ones your own `git` already uses when it pushes.
- **A leaked token** lets someone send messages as your bot, and read updates that
  arrive while they poll — which includes your instructions and the agent's
  replies. Rotate it with BotFather `/revoke`, then `make wizard`.
- **A leaked chat id** is not enough on its own: without the token they cannot send
  as the bot.
- Group chats: the id is trusted, so anyone in that group can drive your agent.
  Only do that with people you would give the repo to.

## Secrets in the repo

The agent reads what you can read. Two habits keep this boring:

```gitignore
.env
.env.*
*.pem
*.key
```

and keep credentials in your secret manager, not a file the agent will happily
`cat` into a commit.

`.env` here is `0600` and never committed; `scripts/doctor.mjs` fails loudly if the
file is missing rather than running with half a config.

## Prompt injection, honestly

The agent reads your repo's text: issues, docs, comments, task bodies. Text inside
a repo can tell the agent to do something you did not ask for, and a model can
follow it. The pipeline limits the damage (branch, gate, no auto-merge by default,
Done only when you say so) but it does not eliminate it. If you feed Gatelane tasks
from an outside tracker, that tracker's content is untrusted input.

## What we do not do

- No telemetry of our own. The only outbound calls are Telegram, your model
  provider, and (if you enable them) GitHub or Jira.
- No shell on a socket. The bot is a local long-poll; there is no port to expose.
- No credentials in logs. Every key the wizard takes - bot token, OpenRouter, GitHub,
  Jira - is echoed back as its first and last four characters only, and the summary
  shows the same masked form. A key too short to hide anything is shown as dots.
  Typed characters are never on screen. Doctor never prints a key, and a token that
  comes back inside a Telegram error is masked before it reaches the chat.

## Two switches that stop the worst accidents

- A task starts on a dirty work tree. The agent's commit can include files that
  were already changed. Set `ALLOW_DIRTY_TREE=false` to refuse that start.
- `BLOCK_SECRET_COMMITS=true` (the default) refuses to commit a file that looks like
  a secret - `.env`, `*.pem`, `id_rsa`, a key-shaped string - and names the file in
  the chat. `bridge/src/secrets.mjs` is the list; add to it if your shop has its own
  patterns.

## Checklist before you trust it with a real repo

- [ ] `.env` is `0600` and `.gitignore`d
- [ ] `TELEGRAM_CHAT_ID` is yours, not a group
- [ ] `GATE_COMMAND` is a real test suite, and it passes on a clean tree
- [ ] `MERGE_REQUIRES_APPROVAL=true` (the default)
- [ ] `.clinerules` says what it must never do
- [ ] The base branch is protected on the remote, so a stray push is refused
- [ ] You have run `make doctor` and it is green
